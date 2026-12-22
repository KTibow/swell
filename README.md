# Swell

Swell puts the song you're playing in the GNOME top bar. The background moves with the music, the line being sung is right
there, and hovering it opens the rest of the lyrics.

<p align="center">
  <img src="docs/img/card.webp" width="400" alt="Swell's lyrics card playing Music by underscores: the line being sung is big and fills in word by word, and the background moves with the song">
</p>

## Install

You need GNOME 48, 49 or 50.

1. Download [**swell.zip**](https://github.com/KTibow/swell/releases/latest/download/swell.zip).
2. Install it:

   ```sh
   gnome-extensions install --force ~/Downloads/swell.zip
   ```

3. Log out and back in, then turn it on:

   ```sh
   gnome-extensions enable swell@kendell.dev
   ```

Play something and it shows up. To update, do steps 1 and 2 again and log out and back in.

## What you get

- **Lyrics that keep up.** They come from [lrclib](https://lrclib.net), and fill in word by word when the song has word
  timing. Swell works out where the song really is, even in Firefox, which only reports whole seconds.
- **A background made for the song.** It takes its colors from the cover, and moves with the kicks, claps and loudness. There are
  four looks:

  ![The same moment in the four looks: contours, dithered, smooth and cells](docs/img/looks.webp)

- **Controls where you'd expect them.** Click the pill or the card to pause, a line to jump there, or drag the seek bar.
- **A matching desktop.** Your GNOME accent color follows the cover, and goes back to yours when the music's gone. You can turn this
  off in Settings.

It works with anything that shows up in GNOME's own media controls: browsers, Spotify, mpv with `mpv-mpris` and so on.

## Prepared songs

Swell can listen to a song ahead of time. A prepared song has every word timed, and a background that also follows the melody and
changes when the song does.

Turn on **Prepare songs I play** in Settings, or list some artists and turn on **Prepare my artists**. The first time, it downloads
about 390 MB of tools and models. From then on it gets songs from YouTube with yt-dlp and works on them one at a time, a few
minutes each, when your computer isn't busy. You need `ffmpeg` for this. Everything runs on your computer, and the audio is
deleted once a song is done.

Settings also has a **Songs** page. It shows what lyrics each song has, helps you publish missing ones, and can find the Splice
samples a song uses.

## Privacy

There's no account, no analytics and no server of ours. Swell asks lrclib for the lyrics of what you play, and downloads the cover if
your player gives a web address for it. To move with a song that isn't prepared, it listens to what your speakers play, never your
microphone, and doesn't store any of it. Preparing songs contacts a few more services, and
[the details are here](docs/DETAILS.md#privacy).

## More

[If something's off](docs/DETAILS.md#troubleshooting), [how to uninstall](docs/DETAILS.md#uninstall), [how it all works](docs/DETAILS.md),
and [a map of the code](docs/ARCHITECTURE.md).

To build it yourself, you need `make`, `glib-compile-schemas` and [uv](https://docs.astral.sh/uv/):

```sh
make install
```

GPL-2.0-or-later.
