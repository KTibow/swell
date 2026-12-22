#!/bin/bash
# Real lrclib, real network, once. Word-synced song and a YouTube-style upload of it; plus a song that isn't there.
. "$REPO/dev/scene.sh"
cat > $HOME/real.json <<J
[{"title":"Diffuse","artist":"acloudyskye","album":"In a while this will all be gone","length_s":227},
 {"title":"acloudyskye - Diffuse (Official Video)","artist":"Some Label Records","album":"","length_s":227,"url":"https://www.youtube.com/watch?v=x"},
 {"title":"Shake Shake","artist":"Geoxor - Topic","album":"","length_s":136,"url":"https://music.youtube.com/watch?v=y"},
 {"title":"repeat","artist":"kiyosumi","album":"","length_s":138,"url":"https://music.youtube.com/watch?v=z"}]
J
gjs -m "$REPO/dev/fake-mpris.js" --name fake --mode precise $HOME/real.json 2>/dev/null &
FAKE=$!
sleep 2
for i in 1 2 3 4; do
  for w in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    k=$(state 900 | grep -o '"kind":"[a-z]*"'); [ "$k" != '"kind":"pending"' ] && break; sleep 1
  done
  echo "$(state 900 | grep -o '"track":"[^"]*"') $k waited ${w}s; $(ev 'String(swellDev.ctl().model.source)+" words:"+swellDev.ctl().model.words+" id:"+swellDev.ctl().model.id')"
  ev 'swellDev.ctl().player.setPosition(21e6); swellDev.ctl().ui.h.onSeekUs(21e6); true' >/dev/null
  sleep 1.5
  [ $i = 1 ] && { clean_desktop; ev 'swellDev.move(1300, 14)' >/dev/null; sleep 1; area real-card 1000 0 600 580; ev 'swellDev.move(10, 500)' >/dev/null; sleep 1; }
  ev 'swellDev.ctl().player.next(); true' >/dev/null; sleep 0.4
done
find $XDG_CACHE_HOME/$NAME -type f | sed "s#$XDG_CACHE_HOME/##" | cut -d/ -f2 | sort | uniq -c
kill $FAKE
