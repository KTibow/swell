// Simulated players against PositionClock, in virtual time. gjs -m tests/position-clock.test.js
import {PositionClock} from '../src/lib/positionClock.js';

// Deterministic RNG so the numbers in docs/DETAILS.md stay reproducible.
let seed = 12345;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const lognorm = (medianMs, sigma) => medianMs * 1000 * Math.exp(sigma * gauss());

class Player {
    constructor({kind = 'truncating', stepUs = 0, rttMs = 2, rttSigma = 0.6, rate = 1} = {}) {
        this.kind = kind;
        this.stepUs = stepUs;
        this.rttMs = rttMs;
        this.rttSigma = rttSigma;
        this.rate = rate;
        this.playing = true;
        this.anchorT = 0;
        this.anchorP = rnd() * 120e6;
    }

    truePos(t) {
        return this.playing ? this.anchorP + this.rate * (t - this.anchorT) : this.anchorP;
    }

    set(t, p) {
        this.anchorT = t;
        this.anchorP = p;
    }

    report(t) {
        const p = this.truePos(t);
        if (this.kind === 'truncating')
            return Math.floor(p / 1e6) * 1e6;
        if (this.stepUs)
            return Math.floor(t / this.stepUs) * this.stepUs * this.rate + this.anchorP - this.anchorT * this.rate;
        return Math.round(p);
    }
}

// Runs one scenario: returns {err(after seconds) -> abs error samples in ms}.
function run(playerOpts, {durationS = 12, event = null} = {}) {
    const player = new Player(playerOpts);
    const clock = new PositionClock();
    // The loop starts at an arbitrary monotonic time and at an arbitrary phase of the player's second.
    let t = 5e9 + rnd() * 1e6;
    player.set(t, player.anchorP);
    clock.reset(t, {playing: true, rate: player.rate});
    const start = t;
    const samples = [];    // [secondsSinceEvent, errMs]
    let eventT = start, fired = false;
    let nextPoll = t;
    let polls = 0;
    const end = start + durationS * 1e6;
    const tick = 10_000;

    while (t < end) {
        if (event && !fired && t - start >= event.at * 1e6) {
            fired = true;
            event.apply(player, clock, t);
            eventT = t;
            nextPoll = t;
        }
        if (t >= nextPoll) {
            // Round trip: dbus + event-loop latency. Value is read at a random moment inside it.
            const rtt = lognorm(player.rttMs, player.rttSigma) + 200 + (rnd() < 0.01 ? 40_000 * rnd() : 0);
            const readAt = t + rtt * (0.2 + 0.6 * rnd());
            clock.onSample(player.report(readAt), t, t + rtt);
            polls++;
            // main-loop scheduling jitter on the timeout
            nextPoll = t + rtt + clock.nextPollDelayMs(t + rtt) * 1000 + lognorm(0.6, 0.8);
        }
        samples.push([(t - eventT) / 1e6, (clock.position(t) - player.truePos(t)) / 1000, fired || !event]);
        t += tick;
    }
    return {samples, polls, mode: clock.mode, jumps: clock.jumps ?? 0};
}

function pct(sorted, q) {
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function report(name, opts, runOpts = {}, n = 200) {
    const buckets = [[0, 0.5], [0.5, 1], [1, 2], [2, 3], [3, 5], [5, Infinity]];
    const rows = buckets.map(() => []);
    let polls = 0, modes = {}, duration = 0;
    for (let i = 0; i < n; i++) {
        const r = run(opts, runOpts);
        polls += r.polls;
        modes[r.mode] = (modes[r.mode] ?? 0) + 1;
        duration += runOpts.durationS ?? 12;
        for (const [s, e, valid] of r.samples) {
            if (!valid)
                continue;
            const b = buckets.findIndex(([a, z]) => s >= a && s < z);
            rows[b].push(Math.abs(e));
        }
    }
    print(`\n${name}  (modes ${JSON.stringify(modes)}, ${(polls / duration).toFixed(1)} polls/s avg)`);
    print('  t after reset |   p50 ms |   p95 ms |   p99 ms |   max ms');
    const out = [];
    buckets.forEach(([a, z], i) => {
        const v = rows[i].sort((x, y) => x - y);
        if (!v.length)
            return;
        const line = [pct(v, 0.5), pct(v, 0.95), pct(v, 0.99), v[v.length - 1]];
        out.push({a, line});
        print(`  ${`${a}-${z === Infinity ? '...' : z} s`.padEnd(13)} | ${line.map(x => x.toFixed(1).padStart(8)).join(' | ')}`);
    });
    return out;
}

const assertions = [];
const late = rows => rows[rows.length - 1].line;

{
    const r = report('Firefox-like: truncated to whole seconds, 2 ms RTT', {kind: 'truncating', rttMs: 2});
    assertions.push(['truncating p99 after 5 s < 25 ms', late(r)[2] < 25]);
    assertions.push(['truncating p95 by 2 s < 40 ms', r[2].line[1] < 40]);
}
{
    const r = report('Firefox-like, loaded desktop: 12 ms RTT, wide jitter', {kind: 'truncating', rttMs: 12, rttSigma: 1});
    assertions.push(['truncating loaded p99 after 5 s < 80 ms', late(r)[2] < 80]);
}
{
    const r = report('Truncating at 1.5x speed', {kind: 'truncating', rate: 1.5});
    assertions.push(['truncating 1.5x p99 after 5 s < 40 ms', late(r)[2] < 40]);
}
{
    const r = report('Precise player (mpv, Spotify), 2 ms RTT', {kind: 'precise', rttMs: 2});
    assertions.push(['precise p99 after 2 s < 8 ms', late(r)[2] < 8]);
}
{
    const r = report('Precise value, refreshed only every 250 ms', {kind: 'precise', stepUs: 250_000, rttMs: 2});
    assertions.push(['stepped p95 after 5 s < 130 ms', late(r)[1] < 130]);
}
{
    const r = report('Truncating, Seeked signal at 6 s (exact value)', {kind: 'truncating'}, {
        durationS: 14,
        event: {
            at: 6,
            apply(p, c, t) {
                const to = rnd() * 100e6;
                p.set(t, to);
                c.onSeeked(p.truePos(t + 800), t + 800);
            },
        },
    });
    assertions.push(['Seeked: p99 immediately < 25 ms', r[0].line[2] < 25]);
}
{
    const r = report('Truncating, jump with NO signal at 6 s', {kind: 'truncating'}, {
        durationS: 14,
        event: {
            at: 6,
            apply(p, c, t) {
                p.set(t, p.truePos(t) + 40e6);
            },
        },
    });
    assertions.push(['unsignalled jump recovers: p95 3-5 s after < 60 ms', r[4].line[1] < 60]);
}
{
    const r = report('Truncating, pause 3 s then resume at 6 s', {kind: 'truncating'}, {
        durationS: 14,
        event: {
            at: 6,
            apply(p, c, t) {
                // Pause and resume: only the status signals say so. The player's position doesn't move across the
                // gap, so the clock's line has to be re-anchored; the length of the gap itself doesn't matter here.
                const pos = p.truePos(t);
                c.setPlaying(false, t);
                c.onSample(Math.floor(pos / 1e6) * 1e6, t + 500, t + 1500);
                c.setPlaying(true, t);
                p.set(t, pos);
            },
        },
    });
    assertions.push(['resume: p95 immediately < 60 ms', r[0].line[1] < 60]);
}

{
    // Firefox's Position adds the time since the page last reported, times the rate, paused or not. Polled every 2 s
    // while paused, it reads as 2 s further on each time; the held position must not follow it. A Seeked still moves it.
    for (const kind of ['truncating', 'precise']) {
        const clock = new PositionClock();
        let t = 5e9;
        const fmt = us => kind === 'truncating' ? Math.floor(us / 1e6) * 1e6 : us;
        clock.reset(t, {playing: true});
        clock.onSeeked(30.4e6, t);
        t += 4e6;
        clock.setPlaying(false, t);
        const held = clock.position(t);
        let worst = 0;
        for (let i = 1; i <= 30; i++) {
            t += 2e6;
            clock.onSample(fmt(held + i * 2e6), t, t + 2000);
            worst = Math.max(worst, Math.abs(clock.position(t + 2000) - held));
        }
        assertions.push([`${kind} player counting while paused: held position stays (moved ${Math.round(worst / 1000)} ms)`, worst < 1000]);
        t += 1e6;
        clock.onSeeked(90e6, t);
        clock.onSample(fmt(90e6 + 2e6), t + 2e6, t + 2e6 + 2000);
        assertions.push([`${kind} counting while paused: Seeked still moves it`, Math.abs(clock.position(t + 2e6) - 90e6) < 1000]);
        // A player that doesn't count while paused and doesn't send Seeked: a poll still finds the new spot.
        t += 3e6;
        clock.onSample(fmt(150.5e6), t, t + 2000);
        assertions.push([`${kind} unsignalled seek while paused is still picked up`, Math.abs(clock.position(t + 2000) - 150.5e6) < 1e6]);
    }
}

print('');
let failed = 0;
for (const [name, ok] of assertions) {
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    if (!ok)
        failed++;
}
print(failed ? `\n${failed} FAILED` : '\nall passed');
if (failed)
    imports.system.exit(1);
