# Swell in detail

How Swell works, what it costs, what it contacts, and what to do when something's off. For installing it, see the
[README](../README.md). For the code, see [ARCHITECTURE.md](ARCHITECTURE.md).

- [Troubleshooting](#troubleshooting)
- [Settings](#settings)
- [Uninstall](#uninstall)
- [The card](#the-card)
- [Sync](#sync)
- [Lyrics](#lyrics)
- [The background](#the-background)
- [Who gets the pill](#who-gets-the-pill)
- [Accent color](#accent-color)
- [Prepared songs](#prepared-songs): [setup](#setup), [what gets prepared, and when](#what-gets-prepared-and-when), [when a
  song can't be prepared](#when-a-song-cant-be-prepared), [cost](#cost), [accuracy](#accuracy), [terminal](#from-a-terminal)
- [The Songs page](#the-songs-page)
- [Album data](#album-data)
- [Privacy](#privacy)
- [What's been tested](#whats-been-tested)
- [Development](#development)
- [Credits and licenses](#credits-and-licenses)

## Troubleshooting

| Symptom | What to do |
|---|---|
| Nothing appears | Run `gnome-extensions info swell@kendell.dev`. If it isn't listed, log out and back in: GNOME only finds new extensions at login. `journalctl -f /usr/bin/gnome-shell \| grep -i swell` shows errors. |
| No pill while music plays | `busctl --user list \| grep mpris` lists the players Swell can see. A player without MPRIS, or a browser tab that hasn't published what it's playing, can't be seen. For mpv, install `mpv-mpris`. |
| The background stands still | It moves only while a song plays, with **Audio-reactive background** on and GNOME's Reduce Animation off. For a song that isn't [prepared](#prepared-songs), it needs `pw-record` or `parec`, and **Background status** in Settings says whether listening works. |
| Lyrics are early or late | Set **Lyric offset**. If lines come before you hear them, as with Bluetooth headphones, use a negative value. |
| Wrong or no lyrics | Look the song up on [lrclib.net](https://lrclib.net). Lyrics fixed there are fixed for everyone. If lrclib had nothing, Swell asks again after 3 days. To ask now: `find ~/.cache/swell/idx -name asked.json -delete`. |
| "lrclib is busy" | lrclib is turning requests away. Swell keeps trying for as long as the song plays. |
| A player you don't want | Switch it off in Settings → **Players**. |
| Accent color stuck | `gsettings reset org.gnome.desktop.interface accent-color` |
| Songs aren't being prepared | The row in Settings says why. The full log is `~/.cache/swell/prep.log`. See [when a song can't be prepared](#when-a-song-cant-be-prepared). |

## Settings

`gnome-extensions prefs swell@kendell.dev`, or **More** in the card.

| Setting | What it does |
|---|---|
| Show the current lyric | Off, the pill shows the title |
| Audio-reactive background, Background look | Whether the background moves, and which of four looks it has |
| Save power on battery | On battery or in power saver, the pill's background moves at 15 frames a second |
| Accent color from album art | See [Accent color](#accent-color) |
| Pill width | 160 to 640 px, 280 by default |
| Players | Players seen recently. Switch one off and Swell ignores it |
| Lyric offset | -5000 to 5000 ms. Positive shows lines earlier |
| Artists | Saves their lyrics for offline use, and is the list **Prepare my artists** uses |
| Prepare songs I play, Prepare my artists | See [Prepared songs](#prepared-songs). Both are off by default |
| Keep preparing on battery | Down to 30% charge. Otherwise it waits until you plug in |
| Count plays per artist | Keeps a count on this computer. Your 10 most played artists join the list |
| Higher quality separation, Keep vocal stems, Size cap | For prepared songs. The cap is 2 GB by default |

**Storage** shows how much space each part of the prepared songs takes, and can clear them one at a time.

One setting is only on the command line: a shortcut that opens the card. It's unset by default.

```sh
gsettings --schemadir ~/.local/share/gnome-shell/extensions/swell@kendell.dev/schemas \
  set org.gnome.shell.extensions.swell toggle-card "['<Super><Alt>l']"
```

## Uninstall

```sh
gnome-extensions uninstall swell@kendell.dev        # puts your accent color back too
rm -rf ~/.cache/swell ~/.local/share/swell          # saved lyrics, prepared songs, and everything they downloaded
dconf reset -f /org/gnome/shell/extensions/swell/   # settings
```

To delete only the prepared songs and their tools, turn off **Prepare songs I play** and **Prepare my artists**, then choose
**Remove prepared-song data and downloads**. That keeps your saved lyrics and the [sample index](#splice-samples).

## The card

Rest the pointer on the pill for 70 ms and it grows into the card, over 400 ms. Move away and it closes after 200 ms.
Hovering doesn't take focus, so you can keep typing in the window underneath.

- **Pause or play:** click anywhere on the pill or the card that isn't a button, a line or the seek bar.
- **Seek:** click a line, or drag the seek bar.
- **Scroll:** the list goes back to following the song 5 s after you stop scrolling, or when you click a line.
- **More** says where the lyrics came from and how they're timed, and opens Settings.
- **Keyboard:** Ctrl+Alt+Tab to the top bar, move to the pill, then Enter, Space or Down. In the card, Tab moves between
  controls, the arrows seek, Space or K pauses, and Esc closes. Swell grabs Esc only while the card is open.
- **Shortcut and touch:** the card opens pinned, and a click or tap elsewhere closes it. On a touchscreen, the first tap
  opens it, and after that a tap on empty space pauses or plays.

The card is up to 400x500 px, and shorter when the lyrics need less. It opens upward if another extension has moved the panel
to the bottom. The pill hides in fullscreen and on the lock screen. With Reduce Animation on, the card appears without
growing, and the background stands still.

## Sync

Firefox rounds the position it reports down to whole seconds ([bug
2085676](https://bugzilla.mozilla.org/show_bug.cgi?id=2085676)), and no player announces its position as it changes. Lyrics
timed straight from that would be up to a second late, and jittery.

But a rounded reading still says something exact. If a poll answered between `t0` and `t1` says `r`, the offset `θ` between
the player's position and our clock is bounded:

```
 r  ≤  position at read time  <  r + 1 s      ⇒      r − t1  ≤  θ  <  r + 1 s − t0

 poll A, mid-second                 [=============================]   1 s wide, says little
 poll B, before tick       [=============================]
 poll C, after tick                                    [=============================]
 intersection                                          [=]   θ is in here
```

`PositionClock` intersects those ranges. It polls every 40 ms until it sees a second tick over, then in short bursts where
the next tick should land, then every 2 s to catch a jump the player didn't announce.

- **Whole-second players** are recognized by every recent value being a whole number of seconds.
- **Precise players,** like mpv and Spotify, get a low-pass over recent readings (the 75th percentile). That also copes with
  players that update their position in steps.
- **`Seeked` signals** are exact even from Firefox, so they're taken as they are.
- **Pause and resume** keep the estimate, so it doesn't start over.

Error in ms against a simulated player, 200 runs each, from `gjs -m tests/position-clock.test.js`:

| Time since the song started | Whole-second player, median / 95th percentile / max | Same on a loaded desktop, 95th | Precise player, 95th |
|---|---|---|---|
| 0-0.5 s | 108 / 391 / 498 | 410 | 1.1 |
| 0.5-1 s | 15 / 137 / 249 | 154 | 0.9 |
| 1-2 s | 5.4 / 21 / 26 | 35 | 0.8 |
| 2-3 s | 3.6 / 9.0 / 13 | 19 | 0.7 |
| 5 s and on | 2.7 / 8.0 / 10 | 7.5 | 0.7 |

After a `Seeked` signal or a resume, the error is under 11 ms right away. In a headless GNOME Shell 50.1, against a scripted
player over real D-Bus on a busy Ryzen 5 3501U mini PC, it settled in 2 to 3 s. After that the median was 1.7 ms, the 95th
percentile 14 ms and the worst 32 ms.

Swell knows what the player says it's playing, not when that leaves your speakers. **Lyric offset** is for the difference.

## Lyrics

Lyrics come from [lrclib.net](https://lrclib.net), and nowhere else. Swell looks for a prepared song first, then in its saved
lyrics, then asks lrclib, starting with an exact lookup and going on to looser searches.

- **Word timing** is used when lrclib has it, then line timing, then plain text.
- **A failed request isn't an answer.** After a timeout or a busy server, Swell retries the same question, waiting a little
  longer each time. It doesn't settle for a looser match, and it doesn't remember the song as missing.
- **Versions stay apart.** The title and an artist have to match, and the length has to be within 3 s. Remixes, live and
  acoustic versions only match themselves. "(Official Video)" and "feat. X" are ignored.
- **Credits can differ.** "Tanger" and "Disphing; Tanger" are the same artist credit if the title, version and length match
  too.
- **YouTube-style names** work: `Artist - Title (Official Video)` under a channel's name, `Artist - Topic`, `ArtistVEVO`.
- **Uploads under a channel's name** count too, when the title says who it's by: "LIZOT - On The Move" from "Diversity". A title
  that only matches someone else's song doesn't.
- **Saved for next time.** Lyrics are kept in `~/.cache/swell`, so playing a song again shows them right away. At most once a
  day per song, it then asks lrclib whether there's better or edited timing. That lrclib has nothing is remembered for 3 days.
- **In the card,** backing vocals in parentheses are dimmer, and lines that repeat are treated as the chorus and set larger.

### Lyrics for your artists

List artists in Settings and Swell saves their lyrics ahead of time, so they show at once and offline. This doesn't need
prepared songs.

lrclib can't list an artist's songs, and a search returns 20 at most. So Swell gets each artist's [albums](#album-data),
searches lrclib for the artist and then for each album (up to 40 searches per artist), and then for each song it still has
nothing for. It sends one search every 1.5 s at most, so a long list takes a while. It carries on where it left off after a
restart.

If lrclib is busy, the row says so, and Swell tries again after 15 s, then waits longer each time, up to 15 minutes. It goes
through each artist again about once a week for new songs and edited lyrics. A single song lrclib didn't have is asked about
again after about 30 days, or 3 if you play it.

## The background

The background takes its colors from the cover: two hues if the cover really has two, otherwise shades of one. White text
keeps a contrast of at least 3:1 on the lightest of them. There are four looks:

| Look | |
|---|---|
| Contours | Five flat bands, like a contour map with a few soft hills |
| Dithered | The same hills in a grain of dots |
| Smooth | The same hills without steps |
| Cells | Twelve flat areas with straight edges |

- **A prepared song's motion is planned ahead,** from the song without its vocals: kicks, claps, other hits, the pitch and
  loudness of the lead melody, and a new layout where the music changes. Swell reads that plan at the player's position, so
  it's right after a seek too.
- **Any other song is listened to while it plays.** A separate process hears what your speakers get, never a microphone. It
  picks out kicks, claps, other hits and loudness, but not the melody, and it can't know what's coming. It runs only while
  such a song plays and the pill is on screen.

What all of `gnome-shell` used on a Ryzen 5 3501U mini PC with integrated graphics, on a virtual 1920x1080 screen at 60 Hz.
The machine was busy with other work, which is most of the spread. (`RIG_GPU=1 dev/rig.sh --size 1920x1080 --
dev/scn-cost.sh`)

| | CPU, of one core | GPU |
|---|---|---|
| No player, or paused | 0-8% | 0-1% |
| Pill, background off | 14-25% | 2% |
| Pill, moving | 19-32% | 3-4% |
| Card, background off | 36-56% | 7% |
| Card, moving | 41-76% | 12-16% |

## Who gets the pill

The player on this computer that started most recently. Media forwarded from another device, through Valent or KDE Connect,
only shows when no local player can. A paused player doesn't get the pill if it hasn't played since you logged in, or if its
artist is a date. `playerctld` is ignored, because it repeats other players.

## Accent color

Swell groups the cover's pixels by hue in OKLCH, scores each group by how much of the cover it takes up and how colorful it
is, and picks the GNOME accent color nearest to the best one. A cover without real color gets slate. Averaging the pixels
goes wrong on covers like these:

| Cover | Averaging the pixels | Swell |
|---|---|---|
| Black with a red logo | slate | **red** |
| Mostly gray, vivid green accent | slate | **green** |
| Half red, half blue | purple | **red** |
| Tiny speck of color on gray | slate | slate |
| Black and white photo | slate | slate |

(`gjs -m tests/palette.test.js`)

It waits 1.2 s after a song starts, so skipping through songs doesn't change your desktop each time. Your own color comes
back when the last player closes, when you turn this off and when Swell is turned off, and also after a crash. If you pick a
color in GNOME's settings while this is on, that becomes your own color.

## Prepared songs

Preparing a song means working it out once, ahead of time, on your computer:

```
 yt-dlp ──▶ audio ──▶ separation ──▶ vocals and the rest ──┬─▶ background plan ─┬─▶ saved ──▶ audio deleted
                                                           └─▶ word timing ─────┘
                                                               (lrclib's lyrics, timed to the vocals)
```

It gives a song word timing, and a background that follows its melody and structure. The result is about 100 KB a song, and
the format is in [SIDECAR.md](SIDECAR.md). A prepared song with lyrics needs no network to play.

- **Prepare songs I play** prepares any song you've played for 30 s, ready for the next time.
- **Prepare my artists** prepares the discographies of the artists you listed.

### Setup

The first time you turn on either switch, Swell asks before it downloads anything. The download is about 330 MB. It needs 600
MB of disk space while it installs and 560 MB after that. It ends by loading the models and timing a second of silence, to
check they work here.

- **The tools** go in `~/.local/share/swell/runtime`, and nothing is added to your PATH: [uv](https://docs.astral.sh/uv/) (a
  fixed version, checked against a SHA-256), Python 3.12, NumPy and ONNX Runtime.
- **The models** go in `~/.cache/swell/models`. Each is a fixed version, checked against a SHA-256.
- **yt-dlp** runs through uv. Swell checks for a new version when it starts preparing, and every 6 hours after that.
- **ffmpeg** is the one thing you have to install yourself. If it's missing, Settings shows the command, and setup carries on
  once it's there.

If setup fails, the row says why and offers **Try again**. If it's interrupted, it carries on the next time Swell starts. It
should work on x86-64 and on 64-bit ARM, but [it hasn't been run on ARM](#whats-been-tested).

### What gets prepared, and when

One song at a time, at the lowest CPU and disk priority, with half your cores (2 to 8 threads). Before each song, Swell works
out what's next from what's on disk:

1. Songs you just played, and sample searches you asked for.
2. Prepared songs by your artists that are missing a part, words first.
3. New songs, with your artists taking turns. For each artist, their own songs come first, then features, then remixes and
   live versions.
4. Prepared songs that lrclib has better lyrics for now. The words are redone, and the rest stays.

Every song Deezer or Apple lists for an artist gets prepared, plus songs only lrclib or YouTube knows until the artist is at
50. Past that, an original only lrclib knows, like a bonus track, still gets prepared if it has timed lyrics and at least three
of lrclib's listings agree on its length. If you take an artist off the list, their prepared songs stay.

It pauses on battery, unless **Keep preparing on battery** is on and there's at least 30% left. It carries on while the
screen is locked, and stops when you log out. It stops when the prepared songs reach the size cap.

**Finding the audio.** An upload has to be within 2 s of the song's length, credit the artist, and not be a remix, live or
other version, unless that's what the song is. Swell tries an upload it already knows first, then YouTube Music, then a plain
YouTube search. The audio is deleted when the song is done. The vocals are kept only if you turn on **Keep vocal stems**.

### When a song can't be prepared

The row in Settings names the song and the step it's on: finding lyrics, searching YouTube, downloading, finding beats,
separating, planning the background, timing words, or finding samples. When something goes wrong:

| What happened | What Swell does |
|---|---|
| The song itself failed | Puts it on the failed list, with the reason and a button to copy the details. It stays there until **Try again**. |
| Nothing on YouTube fits | Marks it "Not on YouTube" on the Songs page, and looks again after 30 days, or 7 for a song you played. After a few in a row, it checks that the search still works. |
| Too few of the words match the singing | Marks it "Couldn't time the lyrics" on the Songs page, with how many matched, and shows the lyrics without timing. For an artist on your list it tries again when the lyrics on lrclib change. |
| YouTube asks if you're a bot | Waits 30 minutes, then twice as long each time, up to 4 hours. |
| Network trouble | Waits 5 minutes, then longer, up to an hour. After six tries the song goes on the failed list. |
| lrclib is down | Tries the song again later, five times over about 75 minutes. Then it prepares the song without lyrics. Playing it still asks lrclib. |
| The models won't load, yt-dlp is broken, the disk is full, or three songs in a row fail the same way | Stops, says why, and waits for **Try again**. |
| It crashed | Starts again after 5 s, then waits longer each time. A song that crashes it three times goes on the failed list. |

`~/.cache/swell/prep.log` has everything: each step, what each search found and why it was passed over, and why work started
and stopped. It starts over at 1 MB, and the one before it is kept as `prep.log.1`.

### Cost

Measured on a Ryzen 5 3501U with 2 threads:

| | |
|---|---|
| A 214 s song | 1 min 40 s, 3 minutes of CPU time, up to 1.7 GB of RAM |
| Only the background, for a 177 s song with timed words | 32 s of CPU time |
| Setup | About 2.5 minutes on a good connection |
| Disk after setup | Word timing model 188 MB, tools 135 MB, Python 110 MB, uv 50 MB, yt-dlp 40 MB, separation model 33 MB |

### Accuracy

Word timing takes lrclib's lyrics, line by line. The model scores how much each moment sounds like each word, and Swell tries
every start and length for every word on a 20 ms grid. The best total for the whole song wins. The model often hears a held word
twice, as it starts and as it ends, so a word can be heard once more before it's over. Besides the scores, that total counts:

- **Length:** how long a word like this usually lasts at this pace.
- **Quiet:** a word doesn't belong where nobody sings, nor a gap where somebody does.
- **lrclib's time:** a line starts close to it. Lyrics without line times are first matched against the whole song at once.
- **Overlap:** a line starts once the one before it is over, unless the scores are clearly better with two voices at once.

This is how far word starts were from songs timed by hand. The weights were set on ten of the fifteen songs, so the five
others are the fairer test. People tap a little late or early all song long, so each song's median error is taken off first.

| | Within 0.1 s | Within 0.3 s | Within 0.5 s | Median error |
|---|---|---|---|---|
| **Five songs it wasn't tuned on, 627 words** | | | | |
| From line-timed lyrics (usual) | 61% | 81% | 86% | 0.07 s |
| From plain lyrics | 60% | 75% | 81% | 0.08 s |
| Spreading words evenly over each line | 20% | 45% | 58% | 0.36 s |
| **All fifteen songs, 3,065 words** | | | | |
| From line-timed lyrics (usual) | 75% | 93% | 95% | 0.05 s |
| From plain lyrics | 73% | 90% | 92% | 0.05 s |
| Spreading words evenly over each line | 16% | 44% | 63% | 0.36 s |

A word ends when the separated voice has dropped 10 dB below that word's own level for 0.2 s, or when the next word starts, or
after 4 s. Before a pause, that's usually 0.08 s early inside a line and 0.15 s early at the end of one, against ends marked by
hand in ten songs. An echo or a backing voice as loud as the singer can hold a word for up to 2.6 s too long.

It does worst on heavily processed vocals. Every word still gets a time then, but it can be wrong. The Songs page shows where
in a song that's likely, going by how clearly each line was heard. In eleven songs timed by hand, about three out of five
marked lines were noticeably off, but it only marked a third of all the lines that were.

The model is [Cohere Transcribe 2.0 Nano](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX), which knows
14 languages: Arabic, Chinese, Dutch, English, French, German, Greek, Italian, Japanese, Korean, Polish, Portuguese, Spanish
and Vietnamese. The songs above are in English.

If lrclib has no lyrics, a prepared song gets its background and no lyrics. Swell doesn't write down lyrics by ear, because
too many were wrong.

If someone later adds word timing for a song on lrclib, that replaces Swell's. If they fix it after that, you get the fix.

### From a terminal

You don't need this. If `swell-prep` is on your PATH or in `~/.local/bin`, Swell uses it instead of setting up its own.

```sh
sudo apt install ffmpeg
uv tool install --python 3.12 ./prep                      # from this repository

swell-prep artists "acloudyskye" "Madeon"                 # find their songs
swell-prep worker --artist "acloudyskye" --artist "Madeon"   # prepare them
swell-prep status
swell-prep next --all                                     # what's next, as JSON
swell-prep add "Madeon" "Shelter"                         # ask for one song
swell-prep file song.ogg --artist "..." --title "..."     # a file you already have
```

Swell doesn't have to be running, but these need `gjs` and the extension's files. Point `SWELL_EXT_DIR` at them if the
extension isn't installed. `YTDLP_ARGS` passes extra options to yt-dlp. `--separator quality` is the same as **Higher quality
separation**. `swell-prep <command> --help` lists the rest.

## The Songs page

Settings → **Songs** has a tab per artist and every song by album, prepared or not. Artists come from your list, from what's
been prepared, and from **Count plays** if it's on. The box above the artists finds artists and songs: type part of a song's
name, and only the songs that match are shown, with whoever they're by. Each song has a chip that says what state it's in.
These want something from you:

| Chip | Meaning |
|---|---|
| No lyrics found | lrclib doesn't have it. You could add it |
| Check lyrics | Over half of the lyrics' lines weren't heard in the song, so they're probably another song's |
| Check this | There's no record of where its lyrics came from |
| Publish this timing | Swell timed the words, and lrclib only had them without timing |
| Failed | It couldn't be prepared, and the card says why |

A finished song says **✅ Word synced**, **✅ Word synced here** (timed on your computer) or **✅ Instrumental**. **Word synced
here** without the ✅ comes with a strip as long as the song: yellow where the timing may be off, faintly tinted where the
lines were heard, and bare where nobody sings. With **Check lyrics**, those lines are red. A song timed before Swell kept track
of that has no ✅ and no strip.

Each song links to its **lrclib** record, **YouTube**, **YouTube Music** and **Genius**. **Publish on lrclibup** opens a site
for adding lyrics to lrclib, with the song's details filled in, and **Copy LRC** copies a prepared song's timed lines to
paste there. Swell itself never publishes anything. After you've clicked Publish, it asks lrclib about that song for a day,
so your version shows up here.

### Splice samples

Swell can find which [Splice](https://splice.com) vocal samples a prepared song uses. Each match is marked Strong, Possible
or Weak, with where in the song it's heard, and links to the sample and its pack on Splice. Weak ones are usually chance.
Phrases under about 5 s, and chops of a note or two, can't be found.

The first **Find samples** downloads an index from [swell-sample-index](https://github.com/KTibow/swell-sample-index), about
27 MB, and builds about 360 MB of tables from it in `~/.cache/swell`. There's no audio in it. From then on, songs get this
when they're prepared. For a song that was prepared before that, **Find samples** downloads its audio again, unless you kept
its vocals.

## Album data

For your listed artists, and for every artist shown on the Songs page once you open it, Swell gets the list of albums and
songs from Deezer and Apple, merged because neither has everything. YouTube Music adds each song's video. None of them needs
an account. The answers are kept for about a week, in `~/.cache/swell/albums`.

## Privacy

There's no account, no analytics and no server of ours. Everything Swell contacts sees your IP address, as any site does.
Beyond that:

**By itself,** with the settings it comes with:

| Contacts | When | What it sends |
|---|---|---|
| lrclib.net | You play a song whose lyrics aren't saved, or were last asked about over a day ago | Its artist, title, album and length, and that it's Swell asking |
| Wherever the cover is | Your player gives a web address for the cover, as Spotify does. Firefox and Chromium give files instead | Only the request for the picture, once per cover |

**Once you list artists or open the Songs page:**

| Contacts | When | What it sends |
|---|---|---|
| api.deezer.com, itunes.apple.com, music.youtube.com | About weekly for each artist, for [album data](#album-data) | The artist's name. YouTube Music gets album titles too |
| lrclib.net | About weekly for each listed artist, and after you click Publish | Artists, albums and song titles |

**Once you agree to prepared songs:**

| Contacts | When | What it's for |
|---|---|---|
| github.com | Setup | uv |
| releases.astral.sh, or github.com | Setup | Python, which uv downloads |
| pypi.org, files.pythonhosted.org | Setup, then every 6 hours while preparing | The Python packages, then new versions of yt-dlp |
| huggingface.co | Setup, and the first song after you turn on **Higher quality separation** | The models |
| www.youtube.com, music.youtube.com, and YouTube's video servers | For each song it prepares | Searching for the song and downloading its audio, through yt-dlp |
| lrclib.net | For each song it prepares, then for better or edited timing: about weekly, and at most once a day when you play one | Lyrics |

**Once you click Find samples:** github.com, the first time, for the index, and YouTube if the song's audio is needed again.
The matching runs on your computer.

**Only as links that open in your browser,** when you click them: lrclib.net, lrclibup.boidu.dev, www.youtube.com,
music.youtube.com, genius.com and splice.com. The **Publish on lrclibup** link has the song's artist, title, album, length
and YouTube ID in it.

Hugging Face and GitHub pass downloads on to their own file servers.

**Audio.** While a song that isn't prepared plays, a separate process analyzes your speaker output in memory, 23 ms at a
time. It's never written to disk and never leaves your computer. A microphone is never used. To stop this, turn off
**Audio-reactive background**.

**What's kept on your computer:** saved lyrics, covers and album data in `~/.cache/swell`; prepared songs, their tools and
play counts, if you count them, in `~/.local/share/swell`; and settings in dconf, which include the names of players it has
seen. See [Uninstall](#uninstall).

## What's been tested

Most testing ran in a throwaway headless GNOME Shell with a scripted player. Swell has also run on one real desktop, GNOME 50
on a Snapdragon laptop, where it was checked by eye and not measured.

| | GNOME 48 (Debian 13) | GNOME 49 | GNOME 50 (Ubuntu 26.04 packages) |
|---|---|---|---|
| `tools/smoke.sh`, 60 checks | pass | not run | pass |
| Installing the zip | | | pass |
| Settings, and turning Swell off and on 15 times without leaks | | | pass |
| Right-to-left, Chinese, Japanese and Korean lyrics, long titles, keyboard | pass | | pass |
| Two monitors, small monitor | | | pass |
| Real lrclib lookups | | | pass |
| Three real prepared songs, against lrclib's line timing | | | 33 of 33 lines right |

Known gaps:

- **GNOME 49** hasn't been run. Its API changes were checked against GNOME's upgrade guides.
- **Real players.** The sync numbers come from simulated and scripted players, not a real Firefox, Chromium, Spotify or mpv.
- **ARM.** Preparing songs hasn't run on a real ARM machine, though the packages it needs exist for ARM.
- **Setup** has run for real on x86-64, but not from inside a real GNOME session.
- **Touchscreens** and pausing on a **real battery** were only tested with stand-ins.
- **Bluetooth delay** isn't corrected by itself. Use **Lyric offset**.
- **Artists with many songs** can end up with some lyrics missing, because lrclib returns 20 results per search.
- **Swell's own text** is only in English so far.

## Development

```sh
make test                      # needs gjs and python3 with NumPy; PREP_PYTHON=/path/to/python picks another Python
make install                   # builds the zip and installs it; needs uv and glib-compile-schemas
make zip && tools/smoke.sh     # a scripted walkthrough in a throwaway headless shell, PASS or FAIL per check
dev/rig.sh [--u2604] -- CMD    # that headless shell, for anything else; --u2604 uses an extracted Ubuntu 26.04
make pot                       # po/swell.pot, for translators
dev/og.sh                      # docs/img/og.png, the picture that links to the repository show; needs Chromium
```

`tools/smoke.sh` doesn't touch your session, settings or audio. It needs `pipewire`, `pipewire-pulse`, `wireplumber`,
`ffmpeg` and `python3`. `make zip` writes `build/swell@kendell.dev.shell-extension.zip`, which a release carries as
`swell.zip`.

GNOME loads an extension's code once per login, so log out and back in after installing a change.

To see what the position clock is doing in a live session, run `touch ~/.cache/swell/debug-sync`, then read
`~/.cache/swell/sync.log`.

[ARCHITECTURE.md](ARCHITECTURE.md) is a map of the code, and [SIDECAR.md](SIDECAR.md) has the format of prepared songs.

## Credits and licenses

Swell is GPL-2.0-or-later.

| | License | |
|---|---|---|
| [Google Sans Flex](https://github.com/googlefonts/googlesans-flex), the lyrics' font | OFL 1.1 | Comes with Swell |
| [Cohere Transcribe 2.0 Nano](https://huggingface.co/onnx-community/cohere-transcribe-2.0-nano-ONNX) by Cohere, as converted to ONNX by onnx-community, for word timing | Apache 2.0 | The first 8 of its 24 layers are downloaded at setup |
| [Beat This!](https://github.com/CPJKU/beat_this) by CPJKU, small0 as [converted to ONNX](https://huggingface.co/jenila-ai/beat-this-small0-onnx) by jenila-ai, for beats | MIT | Downloaded at setup. Its authors note that some of the recordings it was trained on are under copyright |
| [HTD_11k](https://huggingface.co/KTibow/HTD_11k) from [Dichroic](https://github.com/KTibow/dichroic), for separation. A cut-down HTDemucs trained to copy UVR-MDX-NET Voc_FT | MIT | Downloaded at setup |
| [Voc_FT](https://huggingface.co/KTibow/Voc_FT_litert), for higher quality separation. UVR-MDX-NET Voc_FT in another file format | MIT | Downloaded if you turn that on |

uv, Python, NumPy, ONNX Runtime and yt-dlp are downloaded from their own projects, under their own licenses. What
you download with yt-dlp is your responsibility.

Lyrics come from [lrclib.net](https://lrclib.net) and the people who add to it. The YouTube, YouTube Music and Genius logos
belong to their owners.
