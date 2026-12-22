#!/bin/bash
# What the background costs the shell: CPU from /proc, GPU time from the driver's own count for the process (fdinfo, RIG_GPU=1 only), frames drawn,
# the pill opening and closing, and our JS timed directly. For a song that isn't prepared, the helper and its recorder too. Without RIG_GPU=1 the CPU draws too, so its number says nothing about a real desktop.
. "$REPO/dev/scene.sh"
SET="gsettings --schemadir $XDG_DATA_HOME/gnome-shell/extensions/$UUID/schemas set org.gnome.shell.extensions.$NAME"
LOOKS=$(gsettings --schemadir $XDG_DATA_HOME/gnome-shell/extensions/$UUID/schemas range org.gnome.shell.extensions.$NAME look | grep -oE "^'[a-z]+'" | tr -d "'")
S=$(pgrep -x gnome-shell -g 0 | head -1)
cat > $HOME/cost.py <<'PY'
import glob, os, sys, time
pid, seconds, label = sys.argv[1], float(sys.argv[2]), sys.argv[3]
def gpu():     # several files can be one client, which has one count
    seen = {}
    for f in glob.glob(f'/proc/{pid}/fdinfo/*'):
        try:
            d = dict(l.split(':\t', 1) for l in open(f).read().splitlines() if ':\t' in l)
        except OSError:
            continue
        if 'drm-client-id' in d:
            seen[d['drm-client-id']] = int(d.get('drm-engine-gfx', '0 ns').split()[0])
    return sum(seen.values()) / 1e9
def cpu(pid=pid):
    a = open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split()
    return (int(a[11]) + int(a[12])) / os.sysconf('SC_CLK_TCK')
others = sys.argv[4:]     # the helper and its recorder, while they run
g, c, o, t = gpu(), cpu(), [cpu(p) for p in others], time.time()
time.sleep(seconds)
g, c, o, t = gpu() - g, cpu() - c, [cpu(p) - x for p, x in zip(others, o)], time.time() - t
print(f'{label:34} CPU {c / t * 100:5.1f}%  GPU {g / t * 100:5.1f}%', *(f' {n} {x / t * 100:.1f}%' for n, x in zip(('helper', 'recorder'), o)), end='  ')
PY
COUNT='(()=>{const c=swellDev.ctl(); c.__n=c.__us=c.__p=0; if(!c.__w){c.__w=true; const o=c._stepField.bind(c); c._stepField=()=>{const a=imports.gi.GLib.get_monotonic_time(); const r=o(); c.__us+=imports.gi.GLib.get_monotonic_time()-a; c.__n++; return r;};} return true})()'
MORPH='(()=>{const u=swellDev.ctl().ui; if(!u.__w){u.__w=1; const o=u._applyMorph.bind(u); u._applyMorph=()=>{const G=imports.gi.GLib; const a=G.get_monotonic_time(); o(); const b=G.get_monotonic_time(); u.__f.push([a,b-a]);};} u.__f=[]; return true})()'
MORPHREAD='(()=>{const f=swellDev.ctl().ui.__f; if(f.length<3) return "n="+f.length; const gaps=f.slice(1).map((x,i)=>(x[0]-f[i][0])/1000).sort((a,b)=>a-b); const js=f.map(x=>x[1]).sort((a,b)=>a-b); return `frames ${f.length} in ${((f[f.length-1][0]-f[0][0])/1000).toFixed(0)} ms; frame gap p50 ${gaps[gaps.length>>1].toFixed(1)} max ${gaps[gaps.length-1].toFixed(1)} ms; JS per frame p50 ${js[js.length>>1]} max ${js[js.length-1]} us`})()'
measure() { # label
  ev "$COUNT" >/dev/null
  python3 $HOME/cost.py $S 12 "$1" $(pgrep -f "^[^ ]*gjs.* $XDG_DATA_HOME/.*/helper/analyzer.js") $(pgrep -f 'pw-record.*swell-analyzer' -P "$(pgrep -f "$XDG_DATA_HOME/.*/helper/analyzer.js" | head -1)" 2>/dev/null)
  ev '(()=>{const c=swellDev.ctl(); return `${(c.__p/12).toFixed(0)} fps, our JS ${(c.__us/Math.max(1,c.__n)).toFixed(0)} us a step`})()' | cut -d"'" -f2
}
sleep 2
echo "GPU: ${RIG_GPU:+yes}"
python3 $HOME/cost.py $S 8 "no player"; echo
start_fake fake truncating
sleep 3; clean_desktop; sleep 6
ev 'const c = swellDev.ctl(); global.stage.connect("after-paint", () => { c.__p++; }); true' >/dev/null
measure "pill, moving"
ev 'const c=swellDev.ctl(); c._fieldPerFrame=()=>false; true' >/dev/null; sleep 1
measure "pill, moving at the tick's 30 Hz"
ev 'const c=swellDev.ctl(); delete c._fieldPerFrame; true' >/dev/null
$SET visualizer false; sleep 2
measure "pill, still"
ev "$MORPH" >/dev/null
ev 'const r = swellDev.ctl().ui.pillRect; swellDev.move(Math.round(r.x + r.w / 2), 14); true' >/dev/null; sleep 2
[ "$(ev 'swellDev.ctl().ui.p')" = "(true, '1')" ] || { echo "the card didn't open"; kill $FAKE; exit 1; }
echo "opening: $(ev "$MORPHREAD")"
measure "card, still"
$SET visualizer true; sleep 2
for look in $LOOKS; do
  $SET look $look; sleep 1.5
  measure "card, moving, $look"
done
$SET look contours
ev "$MORPH" >/dev/null
ev 'swellDev.move(10, 500)' >/dev/null; sleep 1
echo "closing: $(ev "$MORPHREAD")"
ev 'swellDev.ctl().player.next(); true' >/dev/null; sleep 5
measure "pill, listening live"
ev 'swellDev.ctl().player.playPause(); true' >/dev/null; sleep 4
measure "paused"
kill $FAKE
