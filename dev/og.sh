#!/bin/bash
# Draws the picture links to the repository show: dev/og.html -> docs/img/og.png. GitHub takes it by hand, in the repository's settings
# under Social preview. CHROME picks the browser.
cd "$(dirname "$0")/.." || exit 1
"${CHROME:-$(command -v chromium google-chrome chrome | head -n 1)}" --headless --hide-scrollbars --window-size=1280,640 --allow-file-access-from-files \
  --enable-unsafe-swiftshader --virtual-time-budget=5000 --screenshot="$PWD/docs/img/og.png" "file://$PWD/dev/og.html"
