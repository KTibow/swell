#!/bin/bash
# Run with RIG_SHELL_ARGS= (no --force-animations). Reduced motion through the real setting.
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 3; clean_desktop
say() { echo "animations $(ev 'String(imports.gi.St.Settings.get().enable_animations)'), background from: $(ev 'swellDev.state().from')"; }
gsettings set org.gnome.desktop.interface enable-animations true; sleep 1; say
gsettings set org.gnome.desktop.interface enable-animations false; sleep 1.5; say
ev 'swellDev.move(1300, 14)' >/dev/null; sleep 0.25
state 120 | cut -c50-110
area case-reduced 1000 0 600 580
kill $FAKE
