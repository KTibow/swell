# Per-track sidecars

A sidecar is a JSON file of work done ahead of time for one song. When one exists, the extension reads it and:

- **times lyrics from it** instead of asking lrclib;
- **moves the background with it.** A song without one is listened to while it plays.

So a prepared song with lyrics needs no network.

The times swell works out are the prepared audio's. When most lines of lrclib's lyrics are off by the same amount, prep moves all of them by it, and `made_by.offset` says how far. Lyrics timed by the word on lrclib keep their words' starts. They don't say when a word ends, so prep adds that from the voice, and `made_by.ends` is `voice` when it has. A line with more than 4 s from one word to the next may have slipped: prep times it too, and uses that if the speech model hears the words clearly better there.

## Where it goes

```
~/.local/share/swell/tracks/<key>.json             what song it is: version, match, the tools that made it
~/.local/share/swell/stages/words-4/<key>.json     lyrics, and made_by's origin, source and word counts
~/.local/share/swell/stages/analysis-3/<key>.json  analysis: the background's tracks
~/.local/share/swell/stages/beats/<key>.json       rhythm. Only prep reads it, to plan the background
~/.local/share/swell/stages/samples/<key>.json     samples
```

The stages are separate so one can be measured or cleared across every song, and redoing one runs only the steps it's made from: beats come from the mix alone, and the others need the vocals separated again. For the background alone, a song whose words are timed only has the parts with words in them separated: elsewhere the mix is what it would be planned from anyway. Settings shows both under Storage, and `swell-prep status` shows the sizes. A reader puts them together as one document, the shape described below.

A stage's file says what happened: `state` is `done`, or `none` with a `reason` (it ran and found nothing). `words` is `none` when lrclib had no lyrics, or when it had some and too few of the words matched the singing. That second kind has a `made_by` with the `source` it tried, `lyric_words` and `matched`, so the Songs page can say so and prep knows to try again when the text changes. An `origin` that starts with `transcribed` is from when prep wrote down what its speech model heard instead: too many of those were wrong, so they're ignored when the file is read, and the rest of the song is used. No file means the song has no results for that stage, for whatever reason. Only songs by your artists get looked at, and for those it means the stage gets done. So does timing by hand without `made_by.ends`.

Clearing a stage in Settings deletes its files, for every song. Your artists' songs always have every stage, so theirs is done again, before the songs nobody started on, and nobody else's is. Add that artist later and it gets done, like any missing stage. Lyrics timed by hand on lrclib stay, and so do instrumentals.

When a stage's results change shape or get a lot better, its folder gets a new name (`analysis-3`), in `STAGE_FOLDERS` in `core/io.js` and `STAGES` in prep's `paths.py`. No song has that stage then, so your artists' songs get it done, and the extension deletes the old folder when it starts. From an old words folder it first moves the lyrics timed by hand and the instrumentals.

A sidecar is found through `tracks/aliases/<hash>/<file>`, an entry per credit of `match.artist` with the canonical title and version, so `Tanger` finds a sidecar made for `Tanger, Disphing`. See `songAliases` in `lib/matching.js`. A sidecar's length has to fit too, and a second cut of a song gets its own file with `-<seconds>` on the name.

A player's track is looked up in this order, and only the last step needs the network:

1. The exact key.
2. The video ID in `xesam:url`, against `match.youtube.ids`.
3. Any credit with the canonical title and version.
4. The part of a title after its last ` - `, against a full name on the other side: `inadequate` finds `href - inadequate`, and `x - intro` never finds `y - intro`.
5. Once an lrclib record is in hand, the record's words: the same version, at least half the same 6-word runs, and a shared credit or a close artist name.

The length has to fit within 1 s of `match.audio_s`, or `match.duration_s` in a file that doesn't have it. Uploads of one recording are often shifted by about as much as their lengths differ, so a song 2 s off gets lrclib's lines rather than word sync at the wrong time. The exception is an upload that only ends later: if `match.duration_s` fits within 1 s, the audio within 3 s, and `made_by.offset` was measured at 0.2 s or less, it plays. `match.youtube.closest` says a search found nothing closer to the listing's length than this upload, so it isn't looked for again. A video ID proves it's the same upload, so it only has to be within 3 s, which guards against a stale address.

A match by step 4 or 5 saves the played spelling. The only video ID a song has is the one it was made from: another search hit can be another upload, or another song, and at a track change a player can show one song's link with another's name. All of these live under `tracks/aliases/`, and `linkSidecar` can rebuild them from a sidecar without the network.

A new file's `<key>` is the first 32 hex characters of the SHA-256 of `<artist>\n<title>`, both normalized the way
`src/lib/matching.js` does it (NFKC, lower case, punctuation to spaces, noise like "(Official Video)" removed).
Let the tool work it out:

```sh
gjs -m tools/sidecar.js key --artist "acloudyskye" --title "Diffuse"
```

The length check above is what keeps a different cut of the song from picking up the wrong file, and a remix has another key: either falls through to lrclib instead.

## Schema (version 1)

```jsonc
{
  "version": 1,                         // required; anything else is ignored
  "match": {
    "artist": "acloudyskye",            // the aliases are made from these
    "title": "Diffuse",
    "duration_s": 226.9                 // recommended; omit to accept any length
  },
  "made_by": {"separator": "HTD_11k", "asr": "cohere", "origin": "lrclib line sync + forced alignment", "source": "9f86d081884c7d65", "lyric_words": 300, "matched": 280, "sung_lines": 40, "unsure": [[156.9, 158.2]], "placed": 4, "offset": 0.0},   // what the song index shows

  // Optional. Absent: lyrics come from lrclib as usual, the analysis below still applies.
  "lyrics": {
    "lyricsfile": "version: \"1.0\"\n…", // a Lyricsfile document as a string
    "lrc": "[00:16.74]I saw you…",       // or LRC, enhanced word tags allowed
    "lines": [                           // or the Lyricsfile line shape as JSON
      {"text": "I saw you at the edge", "start_ms": 16742, "end_ms": 20504,
       "words": [{"text": "I ", "start_ms": 16742, "end_ms": 17179}]}
    ],
    "instrumental": true                 // or this: no lyrics, and lrclib isn't asked
  },

  // Optional. Absent: the song is listened to while it plays.
  "analysis": {
    "tracks": {
      "hz": 60,                         // frames per second of song time
      "frames": 10620,
      "of": {                           // name: [how many tracks, numbers in a frame of each, the size of one step, and for some: how many frames, now and before, a look wants at once]
        "bump": [10, 3, 0.002]          // the names and what they mean are the shader's: src/ui/swellEffect.js
      },
      "data": "…"                       // base64 of zlib of the numbers, see below
    }
  },

  // Optional. What prep planned the background by. The extension doesn't read it.
  "rhythm": {
    "beats": [430, 875, …],           // ms, the whole song at one tempo between 75 and 150
    "downbeats": [0, 4, 8, …]         // which beats start a bar
  },

  // Optional. The Splice samples this song uses: docs/ARCHITECTURE.md. Absent: nobody looked. An empty hits: looked, found nothing.
  "samples": {
    "index": "0b92fe4ba7631128", "seconds": 183, "voiced": 0.41,
    "hits": [{"name": "female_everything_chorus_wet_128_Am.wav", "pack": "…", "provider": "…", "bpm": 128, "key": "am",
              "url": "https://splice.com/sounds/sample/<uuid>", "pack_url": "https://splice.com/sounds/packs/<base>/<slug>/samples",
              "score": 7.42, "verdict": "STRONG",           // STRONG from 4, POSSIBLE from 2, otherwise WEAK. Only a few WEAK ones are kept
              "transpose": 4, "stretch": 0.97, "song_bpm": 128,
              "segments": [[15.2, 43.9]],                   // seconds of the song where it's heard
              "variants": 3, "support": ["…"]}]             // other exports of this take; other takes from the pack that fit too
  }
}
```

**The tracks** are plain numbers over time, and nothing in the format says what plans them or what draws them. `data` is every row (a track's one number, all song long) after the other in the order of `of`, as whole steps. Each row is stored as differences of its differences, which are near zero for anything that glides, folded to unsigned (0, -1, 1, -2, …) as 16 bits: first the low byte of all of them, then the high bytes. A track whose past a look wants too (the lead's loudness, which runs outward through its hill) is stored once and read at each of those frames. `prep/swell_prep/tracks.py` writes it and `src/lib/tracks.js` reads it. Between frames the shell goes in a straight line. The cells' tracks have names that start with `cell_`.

Word tokens keep their own trailing whitespace, as Lyricsfile specifies:
`"Dis"`, `"tant "` joins to `Distant `.

## Making one

`swell-prep` does all of this; see [DETAILS.md](DETAILS.md#prepared-songs). To make one by hand from lyrics you already have:

```sh
gjs -m tools/sidecar.js make --artist "acloudyskye" --title "Diffuse" --duration 226.9 --lyricsfile song.synced.yaml
```

`made_by.unsure` has the `[start, end]` of each line that was hardly heard where our timing put it, in seconds, and `made_by.sung_lines` says how many lines there were to hear. The song index draws the first in yellow, or in red when it's over half of them, as the lyrics are probably another song's then. Lyrics timed before these were kept have neither, which says nothing about their timing.

A sidecar's lyrics can change after it's made. When lrclib has the song with word timing done by hand, that replaces our own timing in place, `made_by.origin` becomes `lrclib word sync`, and the background and samples stay. If it's by one of your artists, prep adds the words' ends later. A prepared song that plays shows its own timing at once and then asks lrclib in the background, at most once a day per song (a remembered miss stands for its 3 days), and swaps hand timing in as soon as it finds it.

A listing on lrclib can also be edited and keep its ID. `made_by.source` is the start of a SHA-256 of the text the words came from: the word-synced lyrics as lrclib had them, or else the line-synced or plain ones. When the store has that same listing with other word timing, it replaces the old, and prep adds the ends again. A search for the artist may bring that in, and so does playing the song: at most once a day it asks lrclib for that listing, after its lyrics are showing. Edited lines without word timing mean the words are timed again. In a file from before there was a `source`, word timing is compared with the listing's directly, apart from the ends, and edited lines aren't noticed.
