#!/bin/bash
# Does lyric text actually land between pixels, and does the pan produce a new position on every frame?
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 4; clean_desktop
ev 'swellDev.ctl()._stopTick(); var u=swellDev.ctl().ui; u.open(true); true' >/dev/null; sleep 1
ev 'var v=swellDev.ctl().ui.lyricsView; globalThis.__y=v.column.translation_y; true' >/dev/null
for f in 0 0.25 0.5 0.75 1; do
  ev "swellDev.ctl().ui.lyricsView.column.translation_y=__y+$f; true" >/dev/null; sleep 0.15
  "$REPO/dev/shot.sh" "$OUT/pan$f.png" 1250 200 220 200
done
ev '(()=>{const v=swellDev.ctl().ui.lyricsView; const c=v.column; globalThis.__p=[]; const id=global.stage.connect("after-paint",()=>__p.push(c.translation_y)); v._setScroll(v.scrollY-60,true); imports.gi.GLib.timeout_add(0,700,()=>{global.stage.disconnect(id);return false}); return true})()' >/dev/null
sleep 1
ev 'JSON.stringify(__p.map(x=>Math.round(x*100)/100))' | cut -c1-500
kill $FAKE
