#!/usr/bin/env python3
"""Writes a synthetic song with real structure as 48 kHz stereo s16 WAV: a whole song's arc rendered as audio.
8 bars calm, 4 bars build (riser + snare roll, silent last beat), 8 bars drop, 4 bars breakdown, repeated.
Stdlib only and deliberately cheap: band-limited noise via one-pole filters, sines for bass and pad."""
import math, random, struct, sys, wave
out = sys.argv[1]; seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 90
SR = 48000; bpm = 124; rnd = random.Random(7)
n = int(seconds * SR); data = bytearray()
lp1 = lp2 = lps = 0.0
for i in range(n):
    t = i / SR; beat = t * bpm / 60; barF = (beat / 4) % 24; barI = int(barF); bp = beat % 1
    sec = 'calm' if barI < 8 else 'build' if barI < 12 else 'drop' if barI < 20 else 'breakdown'
    silent = barI == 11 and (beat % 4) >= 3
    w = rnd.uniform(-1, 1); lp1 += 0.05 * (w - lp1); lp2 += 0.35 * (w - lp2); hi = w - lp2; mid = lp2 - lp1
    kick = snare = hat = riser = bassv = 0.0; pad = 0.14
    if sec == 'calm': hat = math.exp(-((beat * 2) % 1) * 18) * 0.10
    elif sec == 'build':
        p = (barF - 8) / 4; pad = 0.14 + 0.05 * p; riser = p; div = 2 if p < .5 else 4 if p < .75 else 8
        snare = math.exp(-((beat * div) % 1) * 12) * (0.12 + 0.3 * p)
    elif sec == 'drop':
        kick = math.exp(-bp * 7); bassv = 0.75 + 0.25 * (1 - math.exp(-bp * 4))
        snare = math.exp(-(((beat - 1) % 2)) * 10) * 0.5; hat = math.exp(-((beat * 2) % 1) * 16) * 0.3; pad = 0.2
    elif sec == 'breakdown': pad = 0.2
    if silent: kick = snare = hat = riser = bassv = 0.0; pad = 0.01
    # saw stack through a one-pole: broadband like a real mix, which is what the absolute dB caps expect
    saw = sum(((t * f) % 1) * 2 - 1 for f in (110.0, 138.6, 164.8, 220.0)) / 4
    lps += (0.08 + 0.3 * (0.6 if sec == 'drop' else riser * 0.8)) * (saw - lps)
    s = 0.0
    s += kick * math.sin(2 * math.pi * (50 + 90 * math.exp(-bp * 30)) * bp * 60 / bpm) * 1.3
    s += bassv * math.sin(2 * math.pi * 55 * t) * 0.7
    s += pad * lps * 3.2
    s += snare * mid * 2.4 + hat * hi * 2.4 + riser * (0.5 * hi + 0.5 * mid)
    if sec == 'drop' and not silent: s += 0.10 * hi + 0.25 * mid
    v = int(math.tanh(s * 1.1) * 0.97 * 32767)
    data += struct.pack('<hh', v, v)
with wave.open(out, 'wb') as f:
    f.setnchannels(2); f.setsampwidth(2); f.setframerate(SR); f.writeframes(bytes(data))
