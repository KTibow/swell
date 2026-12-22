#!/bin/bash
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 3; clean_desktop
gnome-extensions prefs "$UUID" 2>&1 | head -3
sleep 5
ev 'JSON.stringify(global.get_window_actors().map(a=>[a.meta_window.get_title(), a.meta_window.get_wm_class()]))'
shot prefs
# 15 enable/disable cycles with music playing: nothing should accumulate
before=$(ev 'global.stage.get_n_children()+":"+Main.layoutManager.uiGroup.get_n_children()+":"+Main.panel._rightBox.get_n_children()')
for i in $(seq 1 15); do
  gdbus call --session -d org.gnome.Shell.Extensions -o /org/gnome/Shell/Extensions -m org.gnome.Shell.Extensions.DisableExtension "$UUID" >/dev/null; sleep 0.4
  gdbus call --session -d org.gnome.Shell.Extensions -o /org/gnome/Shell/Extensions -m org.gnome.Shell.Extensions.EnableExtension "$UUID" >/dev/null; sleep 0.6
done
sleep 2
after=$(ev 'global.stage.get_n_children()+":"+Main.layoutManager.uiGroup.get_n_children()+":"+Main.panel._rightBox.get_n_children()')
echo "actors before $before after $after"
state 300 | cut -c1-200
kill $FAKE
