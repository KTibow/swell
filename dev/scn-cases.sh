#!/bin/bash
# Screens for the awkward cases. Each track: pill and card.
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 3; clean_desktop
snap() { # name
  area "case-$1-pill" 1000 0 600 34
  ev 'swellDev.move(1300, 14)' >/dev/null; sleep 1
  area "case-$1-card" 1000 0 600 580
  state 500 | sed 's/.*"kind"/kind/' | cut -c1-120
  ev 'swellDev.move(10, 500)' >/dev/null; sleep 0.8
}
nxt() { ev 'swellDev.ctl().player.next(); true' >/dev/null; sleep "${1:-3.5}"; }
nxt 4.6; snap syllables      # Distant Dreams, inside the line
nxt 4;   snap cjk
nxt 4;   snap rtl
nxt 2;   snap long
nxt 2;   snap instrumental
# RTL/CJK long pill scroll, no-art covered by "long".
# Reduced motion: no morph, a still field
# Keyboard: focus the slot, Enter opens with focus on the slider, Esc returns
ev 'swellDev.ctl().ui.slot.grab_key_focus(); true' >/dev/null; sleep 0.3
area case-kbd-focus 1000 0 600 34
ev 'swellDev.key(0xff0d)' >/dev/null; sleep 0.8
ev 'String(swellDev.ctl().ui.p) + " focus-on-slider:" + (global.stage.key_focus === swellDev.ctl().ui.slider)'
ev 'swellDev.key(0xff09)' >/dev/null; sleep 0.2
ev '"tab moved:" + (global.stage.key_focus !== swellDev.ctl().ui.slider)'
ev 'swellDev.key(0xff1b)' >/dev/null; sleep 0.8
ev 'String(swellDev.ctl().ui.p) + " focus-back:" + (global.stage.key_focus === swellDev.ctl().ui.slot)'
ev 'global.stage.set_key_focus(null); true' >/dev/null
# Click a lyric to seek, click the slider
nxt 1.5 # back around to the first track
ev 'swellDev.move(1300, 14)' >/dev/null; sleep 1
state 900 | grep -o '"track":"[^"]*"\|"pos":[0-9.]*'
ev 'const c=swellDev.ctl(); const r=c.ui.lyricsView.rows[3]; const [x,y]=r.get_transformed_position(); swellDev.move(x+40,y+10); true' >/dev/null; sleep 0.5
ev 'const [x,y]=global.get_pointer(); String(global.stage.get_actor_at_pos(imports.gi.Clutter.PickMode.REACTIVE,x,y))' | cut -c1-100
ev 'swellDev.click(); true' >/dev/null; sleep 0.5
echo "line 3 starts at $(ev 'String(swellDev.ctl().model.lines[3].t/1000)')"
state 900 | grep -o '"pos":[0-9.]*\|"active":[0-9]*'
ev 'swellDev.move(10, 500)' >/dev/null; sleep 0.8
# Two players: paused one doesn't steal, playing one does
ev 'swellDev.ctl().player.playPause(); true' >/dev/null; sleep 1
gjs -m "$REPO/dev/fake-mpris.js" --name second --mode precise "$HOME/fx/tracks.json" 2>/dev/null &
S=$!; sleep 2
state 900 | grep -o '"player":"[^"]*"\|"clockMode":"[a-z]*"'
kill $S; sleep 1
state 900 | grep -o '"player":"[^"]*"\|"shown":[a-z]*'
kill $FAKE; sleep 1
state 900 | grep -o '"shown":[a-z]*'
