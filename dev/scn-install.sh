#!/bin/bash
Z=$REPO/build/swell@kendell.dev.shell-extension.zip
rm -rf "$XDG_DATA_HOME/gnome-shell/extensions/$UUID"
gnome-extensions install --force "$Z" && echo "install rc=$?"
ls "$XDG_DATA_HOME/gnome-shell/extensions/$UUID" | head -12 | tr '\n' ' '; echo
gnome-extensions list | grep -c "$UUID"
gnome-extensions info "$UUID" | sed -n 1,8p
