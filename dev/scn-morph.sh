#!/bin/bash
# Steps the morph by hand so frames are exact, then also plays it for real and records timeline frame pacing.
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 3
clean_desktop
sleep 26      # into the drop
ev 'swellDev.ctl().ui.h.onMorphing = null; true'
ev 'var u=swellDev.ctl().ui; u.open(true); u._stopMorph(); true'
mkdir -p "$OUT/morph"
n=0
for p in 0.001 0.02 0.05 0.09 0.14 0.2 0.27 0.35 0.44 0.53 0.62 0.71 0.8 0.88 0.94 0.98 1; do
  ev "swellDev.ctl().ui.p=$p; swellDev.ctl().ui._applyMorph(); true" > /dev/null
  sleep 0.15
  "$REPO/dev/shot.sh" "$OUT/morph/$(printf %02d $n).png" 900 0 700 600
  n=$((n+1))
done
ev 'var u=swellDev.ctl().ui; u.p=1; u._morphFinished(); u.close(true); true'
sleep 1
kill $FAKE
