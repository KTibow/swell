# Sourced inside the rig by scenario scripts. Provides ev (Eval), hover helpers and shots.
ev() { gdbus call --session -d org.gnome.Shell -o /org/gnome/Shell -m org.gnome.Shell.Eval "$1"; }
state() { ev 'JSON.stringify(swellDev.state())' | sed 's/\\\\"/"/g' | cut -c1-${1:-900}; }
OUT=${OUT:-$HOME/shots}; mkdir -p "$OUT"
shot() { "$REPO/dev/shot.sh" "$OUT/$1.png"; }
area() { "$REPO/dev/shot.sh" "$OUT/$1.png" "$2" "$3" "$4" "$5"; }
clean_desktop() {
  ev 'Main.overview.hide(); Main.messageTray.getSources().forEach(s => s.destroy()); true' >/dev/null
  sleep 1
}
A=${SWELL_ASSETS:-$HOME/../../assets}
NAME=$(sed -n "s/^export const NAME = '\(.*\)';/\1/p" "$REPO/src/constants.js")
start_fake() { # name mode [extra args]
  [ -f "$A/song.wav" ] || { mkdir -p "$A" && python3 "$REPO/dev/make-song.py" "$A/song.wav"; }
  python3 "$REPO/dev/fixtures.py" "$HOME/fx" "$XDG_CACHE_HOME/$NAME" "$XDG_DATA_HOME/$NAME"
  gjs -m "$REPO/dev/fake-mpris.js" --name "$1" --mode "$2" --audio "$A/song.wav" "${3:-$HOME/fx/tracks.json}" 2>"$HOME/fake-$1.log" &
  FAKE=$!
}
