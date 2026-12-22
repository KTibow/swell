#!/bin/bash
# The background alone, at given times in prepared songs: pill and card, without what's on them.
#   KIT=<dir with NAME.sidecar.json and NAME.art.png> SONGS="a b" TIMES="100 101" [LOOK=cells] dev/rig.sh -- dev/scn-field.sh
. "$REPO/dev/scene.sh"
mkdir -p "$XDG_DATA_HOME/$NAME/tracks"
for s in $SONGS; do
  cp "$KIT/$s.sidecar.json" "$XDG_DATA_HOME/$NAME/tracks/$(gjs -m "$REPO/src/helper/sidecar-key.js" "Test Artist" "$s").json"
done
python3 - $SONGS > "$HOME/field.json" <<'PY'
import json, os, sys
print(json.dumps([dict(title=s, artist="Test Artist", album="", length_s=300, art=f"{os.environ['KIT']}/{s}.art.png") for s in sys.argv[1:]]))
PY
gjs -m "$REPO/dev/fake-mpris.js" --name fake --mode precise "$HOME/field.json" 2>/dev/null &
FAKE=$!
sleep 3; clean_desktop
ev "swellDev.ctl().settings.set_string('look', '${LOOK:-contours}'); true" >/dev/null
# The clock says what this script says, the card has its full height, and only the background is drawn.
ev 'globalThis.T=0; globalThis.c=swellDev.ctl(); globalThis.u=c.ui; u._wantedHeight=()=>500; u.setWidth(280); c.clock.position=()=>T*1e6;
  const f=u._applyMorph; u._applyMorph=function() { f.call(u); u.card.opacity=u.pillContent.opacity=0; u.fly.hide(); }; true' >/dev/null
for s in $SONGS; do
  sleep 2.5
  echo "$s: moves: $(ev '!!c.sidecar?.tracks && c.source.from === c.sidecar.tracks')"
  for p in 0 1; do
    ev "u.p=$p; u._syncGeometry(); u._applyFrame(); true" >/dev/null
    box=$(ev "(() => { const r=$p ? u.cardRect : u.pillRect; return [r.x, r.y, r.w, r.h].map(Math.round).join(' '); })()" | grep -oE '[0-9]+ [0-9]+ [0-9]+ [0-9]+')
    for t in $TIMES; do
      ev "T=$t-1/60; true" >/dev/null; sleep 0.3
      area "$s-$t-$([ $p = 1 ] && echo card || echo pill)" $box
    done
  done
  ev 'u.p=0; u._applyFrame(); c.player.next(); true' >/dev/null
done
kill $FAKE
