#!/bin/bash
# Real-time position error: the clock inside the shell vs the fake player's truth, over real D-Bus, same monotonic clock.
. "$REPO/dev/scene.sh"
MODE=${MODE:-truncating}
sleep 2
start_fake fake "$MODE"
L=$HOME/clock-$MODE.csv; : > "$L"
sample() { for i in $(seq 1 "$1"); do
  ev '(()=>{const c=swellDev.ctl(); const t=imports.gi.GLib.get_monotonic_time(); return [t,c.clock.position(t),c.clock.uncertainty()].join(",")})()' | sed -E "s/.*'\"?([0-9.,e+-]+)\"?'.*/\1/" >> "$L"
  sleep 0.05
done; }
sleep 0.2
sample 200
ev 'swellDev.ctl().player.setPosition(40e6); true' >/dev/null
sample 60
ev 'swellDev.ctl().player.playPause(); true' >/dev/null; sleep 1.5
ev 'swellDev.ctl().player.playPause(); true' >/dev/null
sample 60
cp "$HOME/fake-fake.log" "$HOME/clock-$MODE.anchors"
python3 - "$L" "$HOME/clock-$MODE.anchors" <<'PY'
import sys,re
rows=[l.strip().split(',') for l in open(sys.argv[1]) if l.count(',')==2]
an=[]
for l in open(sys.argv[2]):
    m=re.match(r'anchor (\d+) ([\d.e+]+) (\w+) ([\d.]+)',l)
    if m: an.append((int(m[1]),float(m[2]),m[3],float(m[4])))
err=[]
for t,p,u in rows:
    t=int(float(t));p=float(p)
    a=[x for x in an if x[0]<=t]
    if not a: continue
    a=a[-1]
    true=a[1]+(t-a[0])*a[3] if a[2]=='Playing' else a[1]
    err.append((t-an[0][0],t-a[0],(p-true)/1000,a[2]))
def pct(v,q): v=sorted(v); return v[min(len(v)-1,int(len(v)*q))]
print("first segment, error (ms) by seconds since the player appeared:", [f"{e[0]/1e6:.1f}s:{e[2]:.0f}" for e in err if e[0]<8e6][::6])
print("samples",len(err))
print("anchors", [(round((a[0]-an[0][0])/1e6,2),round(a[1]/1e6,2),a[2]) for a in an])
last=an[-1][0]; print("after last anchor:", [f"{(e[0]+an[0][0]-last)/1e6:.2f}s:{e[2]:.0f}" for e in err if e[0]+an[0][0]>=last][::5])
for lo,hi,lab in [(0,0.5e6,'<0.5s since anchor'),(0.5e6,1e6,'0.5-1s'),(1e6,2e6,'1-2s'),(2e6,9e9,'>2s')]:
    v=[abs(e[2]) for e in err if lo<=e[1]<hi and e[3]=='Playing']
    if v: print(f"{lab:20s} n={len(v):3d} p50={pct(v,.5):7.1f} p95={pct(v,.95):7.1f} max={max(v):7.1f} ms")
PY
kill $FAKE
