# Architecture

```
 session bus                    shell process (main thread)                          prep's own process, ahead of time
┌───────────────┐   signals    ┌──────────────────────────────────────┐            ┌────────────────────┐
│ MPRIS players │─────────────▶│ PlayerManager   picks who to follow  │            │ swell-prep         │
│ Firefox, mpv… │◀─ Get(Pos) ──│ PositionClock   where is it now?     │            │ audio ─▶ stems     │
└───────────────┘   adaptive   │                                      │            │   hearing.py       │
                               │ LyricsService ──▶ store ──▶ lrclib   │            │   ▼                │
 ~/.cache/swell ◀──── async ───│ ArtLoader ──▶ palette, accent, bands │            │   field.py plans   │
 ~/.local/share/swell ─────────│─▶ sidecar ──▶ tracks at the position │            │   ▼                │
   ▲                           │   └▶ SwellEffect uniforms, PillUI    │            │   tracks.py packs  │
   │                           └──────────────────────────────────────┘            └─────────┬──────────┘
   └─────────────────────────────────────────────────────────────────────────────────────────┘
```

## Rules the code keeps

- **`src/lib/` is pure JS.** No GI imports, so everything in it runs in tests under plain `gjs`, and the helpers can use it.
- **No synchronous file I/O in the shell process.** `core/io.js` is the only file code and it's all `*_async`.
  `lyrics-tool.js next` turns that off for itself with `readOutright()`, and `tools/` use sync reads, but they run in their own processes.
  The position trace that `debug-sync` turns on is the one exception.
- **Nothing exists before `enable()`.** `Controller` is created in `enable()`, and `destroy()` undoes it: every signal,
  timer, later, grab and subprocess.
- **Network failures are not answers.** A lookup is only allowed to fall through to the next, looser lookup when the one
  before it really answered "nothing". See `core/lyrics.js`.

## Why one surface above the panel

The pill isn't a panel child. The panel holds `Slot`, an invisible widget that reserves the width and takes keyboard focus.
The visible shape is one actor tree in `uiGroup`, directly above `panelBox`, so it's above windows and the panel, below
dialogs and the lock screen. That's what lets one shape grow out of the panel without reparenting, without resizing the
panel, and without fighting panel allocation.

The tree is wrapped in `chrome`, which is what `LayoutManager` tracks. `trackFullscreen` makes LayoutManager own that actor's
visibility, so our own show and hide happens one level down, on `surface`.

While closed, `surface` and `bg` are exactly pill-sized, so the offscreen buffer behind `SwellEffect` stays tiny. On hover they
switch to card size plus shadow margin, and the visible rectangle is a uniform: resizing a rectangle in a shader doesn't
reallocate anything or relayout anything. The card itself is laid out once at full size and only clipped and faded.

Lyric row heights are measured when the lyrics load (`LyricsView._measure`), not when the card opens. That's how the card can
place the active line correctly before it has ever been allocated, and how the shared-element label knows where to land.

## The tick

`Controller._tick` runs on a GLib timeout at 30 Hz, not a frame clock, and moves the lyrics and the seek bar. While a background moves, a
`Clutter.Timeline` tied to the surface draws it on every real frame (`PillUI.runField`), as does the one behind `_applyMorph` during a
morph. A drum hit's rise takes 2 or 3 frames, and at 30 Hz most of it would be missed. Saving power, the pill's background goes with
the tick, at 15 Hz. When paused, the tick eases out what's still changing and stops, so nothing is
drawn for a paused pill or a background that stands still. Position polling is its own loop. While paused it slows to once every 2 s,
to notice a seek nobody announced.

## PositionClock

`src/lib/positionClock.js`. See [DETAILS.md](DETAILS.md#sync) for the idea and numbers. It's a pure model with injected time, so the unit test is
a simulation that runs millions of virtual polls in a couple of seconds. `tests/position-clock.test.js` holds the error budget.

## The background

Five flat bands of a height map, like contour lines, in the cover's colors. The height is a function in `ui/looks.js`: a
slope, a wave and ten soft hills (`bump`, `shape`) that take the kicks, claps and other hits. The lead has a hill of its own, the only thing in the
cover's second hue. It isn't raised by notes: `lead.py` follows the lead's pitch and loudness frame by frame, the pitch is where the hill is (`lead`, its head and
its tail) and the loudness how big it is, so it moves with the lead itself and not with the kicks. The shader has the loudness of the last quarter
second (`level`, `swing`), as a change runs outwards from the middle. `there` is how much of a lead there is. Everything that moves in it is a
uniform, `STILL` in `lib/field.js` lists them, and a song's **tracks** are those same numbers over time.

**All the thinking is in prep,** where a whole song can be heard before any of it is drawn. `hearing.py` turns the stems into events (kicks,
claps, other hits, where the music changes) and the lead's pitch and loudness, and `field.plan(heard, seed)` turns those into tracks. That's the seam: a new idea for how the
background should move is a change to `plan`, and as long as it returns the same names nothing else has to know. A different set of
numbers is a change to `plan`, `STILL` and the shader's uniforms. The stored format doesn't change for either.

Storing every number at 60 Hz, and not the plan's own events, is what keeps the shell simple and the hits sharp. It's also why it's small enough:
most of these numbers only glide, and [SIDECAR.md](SIDECAR.md) says how that packs.

**In the shell it's a function of the position and nothing else.** `_stepField` reads the tracks at the clock's position and hands them over, so
seeking, pausing and starting halfway need no code. The clock's position is moved 1/60 s ahead, about when the frame is seen. A change of song or setting blends the numbers over 0.8 s,
and the colors over their own fade. Turned off it's `STILL`, one of the plan's own layouts with nothing playing.

**Colors** come from the cover in `lib/palette.js`: `coverHues` finds one hue, or two if the cover really has two, and `bands` makes five shades of each, dark to light, with the
lightest kept dark enough for white text at 3:1. The shader mixes the two sets by place.

**How it's drawn** is the `look` setting. `ui/looks.js` has an entry for each: its shader, its uniforms, how it stands still, and what plays it live. Contours, dithered and smooth are the same height map.

**A song without tracks** is listened to by `helper/analyzer.js`, a process of its own that reads the output's monitor through `pw-record` and prints what `lib/hearing.js` hears: a line per hit, a hop after it sounds, and 34 a second for how loud and full it is.
`lib/live.js` makes the same numbers from that as `field.plan` does from the whole song: same layouts, heights and springs, a new layout where the kick comes back after 2.2 s without one in which the song got quieter, and no lead. Kicks and claps go by how fast their octaves get louder, not by how loud they are, which keeps most singing out.

**Cells** are the look that isn't a height map: twelve flat cells with straight edges, a power diagram (`ui/cells.js`). A cell has a place and a size, and a hit pushes it, which moves all the edges near it outwards.
Bass notes, claps and the beats of a loud part have a cell each, claps and the hardest beats cut theirs up, and the lead is in one of five by its pitch: that one swells with the lead's level and is the only one in the cover's second hue, while the kicks give way.
`cells.plan` makes its tracks from what `field.plan` makes the hills' from (`field.parts`), and a song's sidecar has both, so another look needs no new preparing. A push is one number in the tracks, and `cellUniforms` in `lib/cells.js` spreads it over the cells around.
A song nobody prepared is played by `lib/cellsLive.js` in one of the layouts in `lib/cellLayouts.js`, which `dev/cell-layouts.py` picks from the plan's own.

## Lyrics store and the artist walk

JS owns lrclib. `core/lrclib.js`, `core/lyricsStore.js`, `core/prefetch.js` and `lib/matching.js` are the only implementation, because lookups, keys and the walk have to work with the extension alone and no Python, and the matching rules are subtle enough that a port would drift. `swell-prep` already needed `gjs` for sidecar keys, so it runs `helper/lyrics-tool.js` as a process (`find`, `walk`, `next`), which exits when its stdin closes.

The store is `~/.cache/swell`: `blobs/`, the lyrics, and `idx/<alias hash>/<id>.json`, one listing, one file per record and credit (`songAliases` in `lib/matching.js`), so two writers can't lose each other's entry and any credit finds a record. Older entries without names in them still work. Prepared songs do the same under `tracks/aliases/`. All writes replace the file atomically. `search-status.json` is what the row reads. It's separate from the worker's `prep-status.json`, so a worker going idle can't read as a finished search. `artist-results.json` in the data dir holds what each artist's last search queued, which is where "12 of 30 prepared" comes from.

**One answer per song.** Whether lrclib has a song is the store's to say, and the card (`lyrics.js`), the Songs page (`answers`) and what to prepare next (`recordFor`) all ask it with the same `find`. There are three answers: found, a listing that fits; not there, `idx/<alias hash>/asked.json` with `none`, written only when lrclib was asked for that very song and came back with nothing; and not asked yet, which is everything else. For an artist who gets searched, opening the Songs page starts a search for those, and they spin as "Checking lrclib" until it has got to them. For anyone else they read "Artist not on your list". A listing always beats a note, so whoever finds one corrects everyone by saving it, and an open page sees `blobs/` change. A full page of 20 with no match proves nothing, since lrclib has no second page, so its note says when but not `none`, and the page counts it as nothing found until it's asked about again. `resolved-2/`, from before, held misses by how a player spelled things, and is ignored.

A song turning up where there was a miss says that miss was wrong, and then so may be the ones beside it. `noteAsked` stamps `wrong` on the note, and `answers` doubts every miss on that album from before then: the page stops claiming it, and the next search asks again. When the card found it, `provenWrong` in `prepRunner` starts that search in a minute, at most once an hour. An ask made since isn't in doubt, so it can't go round.

**The walk** (`prefetch.js`, as `lyrics-tool.js walk`) takes its songs from the catalog and never decides which exist. First come the cheap searches, 20 records each: the artist, then the artist with "anniversary", "bonus" and "edition", then each album in the catalog that still has songs with no word timing, then albums only lrclib names. An album's own search is mostly the songs the stores have too, so the three words are what turns up a bonus track. Then one search for each catalog song with no record and no note, and one for each original only lrclib has that would be left out past the limit, which shows how many listings of it there are. That second step's progress is the notes themselves; the first's is `artists/<hash>.json`, which also keeps the listings, for songs the catalog doesn't have. A miss is asked about again after about 30 days by the walk, and 3 when played. `walk.lock` (a pid, taken over if that process is dead) keeps it to one walker across processes, 1.5 s apart.

**What to prepare next isn't stored.** Before each song the worker runs `lyrics-tool.js next`, a gjs start, and `allSongs` in `core/prepWork.js` works out every song there is, once, with its place in line or why it hasn't one. The worker takes the first that's due, and the Songs page draws the same list (`--all`). Its `add` is the one place that says two listings are the same song: by a shared credit, name and version within 3 s (`SongSet` in `lib/songOrder.js`, under the keys sidecars' aliases use), by the file it's prepared as, and within a walk by the words too (`SongFolder`). It goes through `requests.json` (songs played, sample searches), then for each artist `preparedArtists` gives (the Settings keys, read fresh, or `--artist`) the catalog in `albums/`, then walk and yt-dlp songs the catalog doesn't cover (`uploads.json`, `{artist: {at, songs}}`, each song with the video it was found as; a bare list is the older form). In line are those `alreadyPrepared` doesn't find and `failed.json` doesn't hold back. Video IDs and records come along from those files, and a request carries the video it was played from, if it was played on YouTube, and a song with no record asks `lrclib.find` when its turn comes. Requests come first. Everything else is one line (`lineUp`), whether a song has nothing yet or only lacks a part: artists' own songs before features before other versions, and within those everyone's most popular song, then everyone's second. Popularity is Deezer's rank, kept with the catalog. How much is missing only settles a tie, because the time it takes goes with it: on one 214 s song, 55 s of CPU to separate the vocals, 40 for the words, 84 for the background and beats. Then whoever is played most. A song's place is its place in its artist's whole list, prepared songs included (`placesIn`), since the list is rebuilt each time and otherwise whoever just went would go again; the `--limit` cut is made over that whole list too, so it can't creep forward as songs finish. Store tracks are never cut, so an artist with 50 of those has no room for what only lrclib or yt-dlp knows, except an original with synced lyrics that `AGREEING` listings give the same length: made-up lengths, live takes and wrong credits have one listing, or two. Of several lengths of one name, only the one with the most listings counts, and the others are `unconfirmed`. A song made from an upload that can't be played along with its listing (`wrongCut`) has all of it missing. Complete songs lrclib has better words for now (`worthRebuilding`) come last. Each goes in line once with a `redo` list of its stages, or whole if its file is from before stages or it was made from the wrong upload.

An alias under `tracks/aliases/` can outlive a sidecar, or be wrong, so it's only a pointer, and the song's own file says whether it fits. Either of its lengths will do for being prepared (`match.audio_s`, or `match.duration_s` from the listing), because audio that came out seconds longer than its listing still has to read as prepared. A success that still doesn't, if that ever happens, goes on the failed list rather than round again.

`swell_prep/state.py` keeps what can't be derived: `requests.json`, and `failed.json`, whose entries are failures with a `reason`, or with no reason a song's retry timers (`not_before`, `lyric_tries`, `network_tries`, `crashes`, and `deferred`, the back of the line) or `no_audio`: with `recheck_at`, a song YouTube had nothing of, out of what's next until then and shown as "Not on YouTube"; without it, a released track's name at a length lrclib claims and YouTube has no upload of, out for good unless it's played. Readers of failures filter on `reason`. `prep-status.json` carries the count from the last `next`, which Settings shows while a worker lives; otherwise it's `prep-run.json`'s, from the runner's last look. `prepRunner` stats the source files (`prepSources`) once a minute and only starts a gjs to count when they've changed since the last answer of nothing, so an idle extension costs a few stats. The Songs page runs the same helper with `--all` under the same rule, in a process. Each search in the search lane writes files and nothing else; a "found" line on its output prompts that same look.

`prepRunner` runs the search and the worker as two lanes, not one after the other. The worker holds `worker.lock`, and the search holds `search.lock` for as long as it runs, so an empty list only ends the worker when no search is running; meanwhile it looks again every 15 s. About every 6 hours the watch timer runs the search again. That only does something for what's come due: yt-dlp's search for an artist the stores don't know is redone only after a week (`UPLOADS_FRESH_S` in `cli.py`), and `FRESH_MS` and `WALK_TTL_MS` are a week, scaled from 0.75 to 1.25 by a hash of the name so a list added at once doesn't all come due at once, and catalogs still go one artist at a time, which keeps Apple under its 20 a minute. A walk that comes due keeps its songs and goes round the albums again. A search's reply has the full lyrics, so a listing that was edited is saved again from it (`_keep`), unless the edit lost its word timing or runs past the song's end, or it's a text that was replaced within a week, which is lrclib answering with an old copy (`putRecord`; the index entry's `was` has those). An album that's all word-synced isn't searched again, so playing a prepared song also asks for its own listing, at most once a day (`revalidate` in `lyrics.js`). After a finished walk, `recheckSongs` gives prepared songs the word timing the store now has for them, a newer text of the same listing included (`adoptWordSync`), then asks lrclib directly about up to 25 prepared songs worth asking about (`worthAskingAgain`), each weekly at most, past any remembered miss. `askAboutClicked` does the same for the songs in `lrclibup-asks.json`, at most 20 and for a day: the Songs page asks a minute after the click, on being shown, and on the window coming back into focus, while it's open.

`find` and `walk` give up on an lrclib outage after 90 s: exit 3, and a final line naming the unfinished artists. `walk --patient` doesn't give up. `prepRunner` runs that as a third lane when preparing is off, when the search lane ends on an outage, and to carry on with a search something stopped, then runs the search again with `--no-yt` for the row's sake. The shell itself never walks. A failed request is never written anywhere as a miss.

## Power

`core/power.js` watches properties over D-Bus, and `lib/power.js` decides what they mean. Pausing stops everything prep is doing: a signal to the worker and to both searches, then `reconcile` and `resumeLyrics` to start again from the disk.

## Prepared songs at run time

The extension owns this, not Settings, so it survives Settings closing. `core/prepRunner.js` settles on what the switches say
whenever one changes and on every enable: nothing until `prepare-consent` matches the backend, then `core/prepSetup.js` if the
tool isn't there, then the worker if there's something to prepare. Switches off stops both. A tool found on PATH or in `~/.local/bin` skips
consent and setup. It reports through `~/.local/share/swell/prep-run.json`, including each command's last exit status; Settings polls that and
`prep-status.json` and turns them into words with `lib/prepPlan.js`. Those words only state what the disk shows. Command output goes to
`~/.cache/swell/prep.log`. Settings writes only keys, except Remove, which deletes files itself so it works
with the extension off.

`lib/prepPlan.js` holds what gets installed: `BACKEND` names the speech model people agree to download, and `UV` is the pinned release
and its checksums. A failed setup stays failed until **Try again**, because retrying by itself could fetch gigabytes in a
loop. An interrupted one carries on at the next enable. A new wheel in an updated extension reinstalls without asking, unless the
backend changed, which asks again.

Without a terminal uv prints no live progress, so the row reports `du` of the runtime directory every 5 s, not a percentage.

## The song index

Settings has a Songs page (`songIndexPage.js`, loaded only by preferences): a tab per artist, a header per album, a colored card per song with a chip saying what it needs, and each song's links. Its rows are `allSongs`' list, as `core/songIndexData.js` gets it from the helper. `lib/songIndex.js` only says how each one looks, puts them under tabs and releases, and does the page's search (`findSongs`). The one thing it leaves out is an `unconfirmed` song nothing has come of: a length only lrclib claims. `plays.json` and `played-songs.json`, which says which songs were played, are only written with Count plays on. An artist gets a tab for being listed, played or prepared. lrclib gives no track numbers, so albums and songs go by name.

Links open in the default browser. lrclibup takes `title`, `artist`, `album`, `duration` and `videoId`, and decodes them once more than a browser does, so they're encoded twice. Nothing is published from here.

## Samples

Which Splice samples a song uses. `helper/sample-match.js` runs `lib/samples/`, under `gjs` in its own process. It's single-threaded and reads a stem as raw 16 kHz floats. The index stays out of the extension's zip: it's the matcher's files, in `<data>/swell/sample-index/`. They hold contours and catalog metadata, no audio. The first search checks their sha256s, decodes them and builds the hash tables into `<cache>/swell/sample-index/<version>/`, which every later search just reads. Remove clears that cache, not the index. `swell_prep/samples.py` downloads the index from the swell-sample-index repo's release, checked against a pinned sha256, the first time someone presses **Find samples**. Until then songs are prepared without samples.

`prep.py` writes the vocal stem out while it has it and matches after the words are done, so the two models' memory never stacks. A matcher failure is logged and the song is finished anyway. For a song already prepared, **Find samples** on its card adds its sidecar to the `find-samples` key, the extension asks for it with `swell-prep samples`, and a `job: samples` request goes first. It needs the stem, so unless the song's stem was kept that's a new download of the same upload and a new separation. With both preparing switches off, `worker --only-samples` does these and leaves everything else alone.

Splice's pages serve previews, so listening happens there and nothing here hosts or plays audio.
