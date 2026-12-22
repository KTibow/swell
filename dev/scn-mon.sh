#!/bin/bash
# Card geometry on a small primary monitor, and with two monitors.
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 3; clean_desktop
ev 'JSON.stringify(Main.layoutManager.monitors.map(m=>[m.x,m.y,m.width,m.height]))'
ev 'const u=swellDev.ctl().ui; u.open(false); true' >/dev/null
sleep 1
state 200 | cut -c1-140
shot mon
ev 'swellDev.ctl().ui.close(); true' >/dev/null
kill $FAKE
