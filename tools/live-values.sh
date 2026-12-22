#!/bin/bash
# tools/live-values.sh [seconds]   What the audio path is doing on this machine, right now, live.
# Captures your speaker output for the duration (default 10 s), like the extension does. Nothing is stored.
set -u
SECS=${1:-10}
HERE=$(cd "$(dirname "$0")/.." && pwd)
NAME=$(sed -n "s/^export const NAME = '\(.*\)';/\1/p" "$HERE/src/constants.js")
UUID=$(python3 -c "import json; print(json.load(open('$HERE/src/metadata.json'))['uuid'])")
EXT="$HOME/.local/share/gnome-shell/extensions/$UUID"
HELPER="$EXT/helper/analyzer.js"; [ -e "$HELPER" ] || HELPER="$HERE/src/helper/analyzer.js"

echo "== extension"
gsettings --schemadir "$EXT/schemas" get "org.gnome.shell.extensions.$NAME" audio-status 2>/dev/null || echo "not installed"
echo "== output"
wpctl inspect @DEFAULT_AUDIO_SINK@ 2>/dev/null | grep -E 'node.name|node.description|api.bluez5.codec' | sed 's/^ *\*\? */  /'
# What the sink says its latency is. Whether the player already counts it is another question; see docs/DETAILS.md.
pw-dump 2>/dev/null | python3 -c "
import json,sys
d=json.load(sys.stdin)
for o in d:
    i=o.get('info')
    if not isinstance(i,dict): continue
    p=i.get('props',{})
    if p.get('media.class')!='Audio/Sink': continue
    q=i.get('params',{}).get('ProcessLatency')
    print(' ',p.get('node.name'),'state',i.get('state'),'ProcessLatency',q,'node.latency',p.get('node.latency'),'latency.internal.ns',p.get('latency.internal.ns'))
"
echo "== our stream (if the extension is capturing)"
pw-link -l 2>/dev/null | grep -A1 -- "-analyzer" | head -8
echo "== live values from a separate helper, ${SECS}s. size should move with the music, and kicks and claps show up as they sound."
printf '  %-6s %-6s %s\n' size onset 'hits since the last line'
( echo run; sleep "$SECS"; echo quit ) | SWELL_NODE_NAME="$NAME-debug" gjs -m "$HELPER" 2>&1 | awk '$1=="h"{hits=hits " " $2} $1=="v" && ++n%15==1{printf "  %-6s %-6s%s\n",$2,$3,hits; hits=""; fflush()} $1=="s"{print "  status:",$0; fflush()}'
