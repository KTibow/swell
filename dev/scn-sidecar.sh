#!/bin/bash
# A sidecar with nothing but lyrics: it's used instead of lrclib, and the song is listened to.
. "$REPO/dev/scene.sh"
cat > $HOME/one.json <<J
[{"title":"Sidecar Song","artist":"Test Artist","album":"x","length_s":100}]
J
printf 'version: "1.0"\nmetadata:\n  title: Sidecar Song\n  artist: Test Artist\nlines:\n  - text: only here because of the sidecar\n    start_ms: 500\n    end_ms: 60000\n    words:\n      - text: "only "\n        start_ms: 500\n      - text: "here "\n        start_ms: 2000\n' > $HOME/l.yaml
echo "sidecar at: $(gjs -m "$REPO/tools/sidecar.js" make --artist "Test Artist" --title "Sidecar Song" --duration 100 --lyricsfile $HOME/l.yaml)"
gjs -m "$REPO/dev/fake-mpris.js" --name fake --mode precise $HOME/one.json 2>/dev/null &
F=$!
sleep 6
echo "$(state 900 | grep -o '"kind":"[a-z]*"') $(ev 'String(swellDev.ctl().model.source)') background from: $(ev 'swellDev.state().from')"
kill $F
