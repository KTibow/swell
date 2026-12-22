#!/bin/bash
# dev/shot.sh OUT.png [x y w h]  — screenshot via org.gnome.Shell.Screenshot (needs devtool unsafe mode).
OUT=$1
if [ $# -ge 5 ]; then
  gdbus call --session -d org.gnome.Shell.Screenshot -o /org/gnome/Shell/Screenshot -m org.gnome.Shell.Screenshot.ScreenshotArea "$2" "$3" "$4" "$5" false "$OUT" >/dev/null
else
  gdbus call --session -d org.gnome.Shell.Screenshot -o /org/gnome/Shell/Screenshot -m org.gnome.Shell.Screenshot.Screenshot false false "$OUT" >/dev/null
fi
