#!/bin/bash
# A song nobody prepared, listened to while it plays: whether what's heard arrives, and the pill and the card in every look.
#   SWELL_ASSETS=<dir with song.wav, maybe song.png> [AT=60] dev/rig.sh -- dev/scn-live.sh
. "$REPO/dev/scene.sh"
EXT=$XDG_DATA_HOME/gnome-shell/extensions/$(python3 -c "import json; print(json.load(open('$REPO/src/metadata.json'))['uuid'])")
SET="gsettings --schemadir $EXT/schemas"
printf '[{"title":"Unprepared","artist":"Test Artist","album":"","length_s":300,"art":"%s"}]' "$A/song.png" > "$HOME/live.json"
start_fake fake precise "$HOME/live.json"
sleep 3; clean_desktop
ev 'const a=swellDev.ctl().audio, n=globalThis.heard={}; for (const k of ["onHit","onSound"]) { const f=a[k]; a[k]=x => { const w=x.kind ?? "sound"; n[w]=(n[w] ?? 0)+1; f(x); }; } true' >/dev/null
ev "swellDev.ctl()._seek(${AT:-60}e6); true" >/dev/null
sleep 10
echo "after 10 s: $(ev 'JSON.stringify([heard, swellDev.state().from, swellDev.state().capture])')"
for look in $($SET range org.gnome.shell.extensions.$NAME look | grep -oE "^'[a-z]+'" | tr -d "'"); do
  $SET set org.gnome.shell.extensions.$NAME look "$look"; sleep 1.5
  shot "live-$look-pill"
  ev 'swellDev.ctl().ui.openWithFocus(); true' >/dev/null; sleep 1.5
  shot "live-$look-card"
  ev 'swellDev.ctl().ui.close(); true' >/dev/null; sleep 1
done
ev 'swellDev.ctl().player.playPause(); true' >/dev/null; sleep 1
echo "paused: $(ev 'swellDev.state().capture'), recorders left: $(pw-dump | grep -c '"node.name": ".*-analyzer"')"
kill $FAKE
