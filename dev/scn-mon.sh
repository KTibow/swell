#!/bin/bash
# The pill and the card through a change of monitors: scales differ, one is unplugged, the panel moves. Look at the shots: the
# shape has to fit its text on each. Needs a second monitor:
#   RIG_SHELL_ARGS="--force-animations --virtual-monitor 2560x1600" dev/rig.sh --u2604 -- dev/scn-mon.sh
. "$REPO/dev/scene.sh"
go() { # name, then what dev/monitors.js takes
  gjs -m "$REPO/dev/monitors.js" "${@:2}"
  sleep 2.5
  ev 'const u=swellDev.ctl().ui; JSON.stringify([u.pillRect, u.slot.get_transformed_position()])'
  shot "$1"
  ev 'const u=swellDev.ctl().ui; u.open(true); true' >/dev/null; sleep 1.2
  shot "$1-card"
  ev 'swellDev.ctl().ui.close(); true' >/dev/null; sleep 0.8
}
start_fake fake truncating
sleep 3; clean_desktop
go 1-only1x 0:1:1
go 2-only2x 1:2:1
go 3-back1x 0:1:1
go 4-both-on1x 0:1:1 1:2:0
go 5-both-on2x 0:1:0 1:2:1
go 6-unplugged1x 1:2:1
kill $FAKE
