#!/usr/bin/env python3
"""Kills the rig mid-run with SIGINT and SIGTERM, as Ctrl-C and timeout do, and checks nothing is left."""
import os, shutil, signal, subprocess, sys, time
repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
rig = os.path.expanduser('~/.cache/swell-dev/rig-leak')
def left():
    out = subprocess.run(['pgrep', '-fa', rig + '/'], capture_output=True, text=True).stdout.splitlines()
    return [l[:90] for l in out if 'test-leak' not in l]
bad = 0
for sig in (signal.SIGINT, signal.SIGTERM):
    p = subprocess.Popen([repo + '/dev/rig.sh', '--', 'sleep', '60'], env={**os.environ, 'SWELL_RIG': rig},
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    time.sleep(9)
    before = len(left())
    p.send_signal(sig)
    p.wait(timeout=30)
    time.sleep(1)
    now = left()
    print(f'{sig.name}: {before} rig processes before, {len(now)} after, exit {p.returncode}')
    for l in now:
        print('   ', l)
    bad += len(now)
shutil.rmtree(rig, ignore_errors=True)
print('leftover dir:', os.path.exists(rig))
sys.exit(1 if bad else 0)
