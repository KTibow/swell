#!/bin/bash
. "$REPO/dev/scene.sh"
start_fake fake truncating
sleep 4
clean_desktop
state
area pill-calm 900 0 700 36
sleep 8
area pill-verse 900 0 700 36
sleep 16
area pill-drop 900 0 700 36
state
ev 'swellDev.move(1300, 14)'
sleep 1.2
shot card-drop
state
sleep 18
area card-breakdown 900 0 700 600
ev 'swellDev.move(600, 500)'
sleep 1
shot closed
kill $FAKE
