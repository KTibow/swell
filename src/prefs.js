import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {cacheDir, dataDir, readJson} from './core/io.js';
import {externalBinary, managedBinary} from './core/prepSetup.js';
import {searchStatusPath} from './core/prefetch.js';
import {ArtistEditor} from './lib/artistList.js';
import {aliasNames, sidecarKey} from './core/sidecar.js';
import {artistStats, BACKEND, DISK_SIZE, DOWNLOAD_SIZE, prepView, removablePaths, searchView} from './lib/prepPlan.js';
import {clearStage, deleteFolderFiles, folderSize, holdsResults, usagePaths} from './core/stages.js';
import {SongIndexPage} from './songIndexPage.js';

export default class SwellPreferences extends ExtensionPreferences {
    // What prepared songs take up, by stage. Clearing always means the same thing: your artists' songs get that stage done again, and everyone else's don't.
    _storageGroup(window, settings) {
        const group = new Adw.PreferencesGroup({title: _('Storage')});
        const paths = usagePaths();
        const cleared = cost => _('Your artists\' songs then get it done again, %s per song. Other songs go without.').replace('%s', cost);
        const MINUTES = _('minutes of CPU');
        const rows = [
            ['words', _('Word timing'), _('Without it, a song uses lrclib\'s timing'), _('%s Timing done by hand on lrclib stays.').replace('%s', cleared(MINUTES))],
            ['analysis', _('Visual analysis'), _('Without it, a song\'s background only follows what\'s heard'), cleared(MINUTES)],
            ['beats', _('Beats'), _('Used when a song\'s background is planned'), cleared(_('half a minute of CPU'))],
            ['samples', _('Sample matches'), _('Without them, a song shows no samples'), cleared(MINUTES)],
            ['stems', _('Kept vocal stems'), _('Without them, Find samples downloads and separates the song again'), _('Find samples will download and separate each song again.')],
            ['models', _('Models and tools'), _('Shared by every song. Removing prepared-song data above takes these too'), null],
        ].map(([key, title, subtitle, warning]) => {
            const row = new Adw.ActionRow({title, subtitle});
            const size = new Gtk.Label({css_classes: ['dim-label', 'numeric'], valign: Gtk.Align.CENTER});
            row.add_suffix(size);
            const entry = {key, size, clear: null};
            if (warning) {
                entry.clear = new Gtk.Button({label: _('Clear'), valign: Gtk.Align.CENTER});
                row.add_suffix(entry.clear);
                entry.clear.connect('clicked', () => {
                    const dialog = new Adw.AlertDialog({heading: _('Clear %s?').replace('%s', title.toLowerCase()), body: warning});
                    dialog.add_response('cancel', _('Cancel'));
                    dialog.add_response('clear', _('Clear'));
                    dialog.set_response_appearance('clear', Adw.ResponseAppearance.DESTRUCTIVE);
                    dialog.set_close_response('cancel');
                    dialog.connect('response', (d, response) => {
                        if (response !== 'clear')
                            return;
                        const go = key === 'stems' ? Promise.resolve(deleteFolderFiles(paths.stems)) : clearStage(key);
                        go.catch(e => window.add_toast(new Adw.Toast({title: e.message}))).finally(refresh);
                    });
                    dialog.present(window);
                });
            }
            group.add(row);
            return entry;
        });
        const refresh = () => {
            let total = 0;
            for (const r of rows) {
                const bytes = [paths[r.key]].flat().reduce((n, p) => n + folderSize(p), 0);
                total += bytes;
                r.size.label = GLib.format_size(bytes);
                if (r.clear)
                    r.clear.sensitive = holdsResults(paths[r.key]);
            }
            group.description = _('%s in all').replace('%s', GLib.format_size(total));
        };
        refresh();
        return group;
    }

    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        // Wide enough for the song index's tabs and links. Settings keeps to its own width in the middle.
        window.set_default_size(960, 720);

        const page = new Adw.PreferencesPage();
        window.add(page);

        const songIndex = new SongIndexPage(window, settings);
        const library = new Adw.PreferencesGroup();
        page.add(library);
        const songs = new Adw.ActionRow({title: _('Songs'), subtitle: _('Every song by your artists, what state its lyrics are in, and the links for fixing them'), activatable: true});
        songs.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        songs.connect('activated', () => window.push_subpage(songIndex.page));
        library.add(songs);

        const look = new Adw.PreferencesGroup({title: _('Pill')});
        page.add(look);
        const bind = (row, key, prop = 'active') => settings.bind(key, row, prop, Gio.SettingsBindFlags.DEFAULT);

        const lyrics = new Adw.SwitchRow({title: _('Show the current lyric'), subtitle: _('Otherwise the pill shows the title')});
        bind(lyrics, 'show-lyrics-in-pill');
        look.add(lyrics);

        const viz = new Adw.SwitchRow({
            title: _('Audio-reactive background'),
            subtitle: _('Analyzes speaker output in a separate process while a song that isn\'t prepared plays. Nothing is stored. Off means a still background and no capture.'),
        });
        bind(viz, 'visualizer');
        look.add(viz);

        const status = new Adw.ActionRow({title: _('Background status'), subtitle: settings.get_string('audio-status') || _('Nothing has played yet')});
        settings.connect('changed::audio-status', () => {
            status.subtitle = settings.get_string('audio-status') || _('Nothing has played yet');
        });
        look.add(status);

        const looks = [['contours', _('Contours')], ['dithered', _('Dithered')], ['smooth', _('Smooth')], ['cells', _('Cells')]];
        const picker = new Adw.ComboRow({title: _('Background look'), model: Gtk.StringList.new(looks.map(([, name]) => name))});
        const show = () => {
            picker.selected = looks.findIndex(([name]) => name === settings.get_string('look'));
        };
        show();
        settings.connect('changed::look', show);
        picker.connect('notify::selected', () => settings.set_string('look', looks[picker.selected][0]));
        look.add(picker);

        const savePower = new Adw.SwitchRow({title: _('Save power on battery'), subtitle: _('On battery or in power saver, the pill\'s background redraws 15 times a second')});
        bind(savePower, 'save-power');
        look.add(savePower);

        const accent = new Adw.SwitchRow({title: _('Accent color from album art'), subtitle: _('Your own accent color comes back when this is off')});
        bind(accent, 'accent-from-art');
        look.add(accent);

        const width = new Adw.SpinRow({title: _('Pill width'), adjustment: new Gtk.Adjustment({lower: 160, upper: 640, step_increment: 10, page_increment: 40})});
        bind(width, 'pill-width', 'value');
        look.add(width);

        const players = new Adw.PreferencesGroup({title: _('Players'), description: _('Players seen recently. Switch one off and the pill ignores it. Media forwarded from another device only shows when nothing on this computer can.')});
        page.add(players);
        const addPlayerRow = entry => {
            const [key, label, origin] = entry.split('\t');
            const row = new Adw.SwitchRow({title: label, subtitle: origin === 'forwarded' ? _('Forwarded from another device') : ''});
            row.active = !settings.get_strv('ignored-players').includes(key);
            row.connect('notify::active', () => {
                const list = settings.get_strv('ignored-players').filter(e => e !== key);
                settings.set_strv('ignored-players', row.active ? list : [...list, key]);
            });
            players.add(row);
        };
        const seen = settings.get_strv('seen-players');
        seen.forEach(addPlayerRow);
        for (const key of settings.get_strv('ignored-players')) {
            if (!seen.some(e => e.startsWith(`${key}\t`)))
                addPlayerRow(`${key}\t${key.replace(/^id:/, '')}`);
        }
        if (!seen.length && !settings.get_strv('ignored-players').length)
            players.add(new Adw.ActionRow({title: _('None yet')}));

        const sync = new Adw.PreferencesGroup({title: _('Sync')});
        page.add(sync);
        const offset = new Adw.SpinRow({
            title: _('Lyric offset (ms)'),
            subtitle: _('Positive shows lines earlier. If lines come before you hear them, as with Bluetooth headphones, try a negative value.'),
            adjustment: new Gtk.Adjustment({lower: -5000, upper: 5000, step_increment: 50, page_increment: 250}),
        });
        bind(offset, 'lyric-offset-ms', 'value');
        sync.add(offset);

        const prep = new Adw.PreferencesGroup({
            title: _('Lyrics and songs'),
            description: _('Listing an artist saves their lyrics, so they show instantly and offline: one search every couple of seconds in the background, carrying on after a restart. A prepared song also plays with word timing, and its background moves with it. Its audio comes from yt-dlp, and it all runs on this computer at idle priority, minutes of CPU per song.'),
        });
        page.add(prep);
        const lyricsSource = _('Lyrics are on, from lrclib.net');
        const lyricsRow = new Adw.ActionRow({title: _('Lyrics'), subtitle: lyricsSource, use_markup: false});
        const lyricsSpinner = new Adw.Spinner({visible: false, valign: Gtk.Align.CENTER});
        lyricsRow.add_suffix(lyricsSpinner);
        prep.add(lyricsRow);
        const artistList = new Adw.EntryRow({title: _('Artists, separated by commas'), show_apply_button: true});
        artistList.text = settings.get_strv('artists').join(', ');
        prep.add(artistList);
        const autoHint = _('A song played for 30 s gets prepared, so next time it starts instantly');
        const artistsHint = _('Prepares songs by the artists above');
        const autoPrep = new Adw.SwitchRow({title: _('Prepare songs I play'), subtitle: autoHint, use_markup: false});
        const artistsOn = new Adw.SwitchRow({title: _('Prepare my artists'), subtitle: artistsHint, use_markup: false});
        prep.add(autoPrep);
        prep.add(artistsOn);
        const bump = key => settings.set_uint(key, settings.get_uint(key) + 1);
        const editor = new ArtistEditor({
            settings,
            preparing: () => artistsOn.active,
            schedule: (fn, ms) => {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                    fn();
                    return GLib.SOURCE_REMOVE;
                });
                return () => GLib.source_remove(id);
            },
        });
        artistList.connect('changed', () => {
            if (artistList.text !== settings.get_strv('artists').join(', '))
                editor.typed(artistList.text);
        });
        // The text stays as typed: setting it here would count as an edit, and bring the apply button straight back.
        artistList.connect('apply', () => editor.apply(artistList.text));

        const consented = () => settings.get_string('prepare-consent') === BACKEND.consent;
        const askConsent = onYes => {
            const dialog = new Adw.AlertDialog({
                heading: _('Turn on prepared songs?'),
                body: _('This downloads about %s once and keeps about %s: yt-dlp, separation models, and a speech model for word timing. It all runs on this computer, and your songs stay here.').replace('%s', () => DOWNLOAD_SIZE).replace('%s', () => DISK_SIZE),
            });
            dialog.add_response('no', _('Not now'));
            dialog.add_response('yes', _('Download'));
            dialog.set_response_appearance('yes', Adw.ResponseAppearance.SUGGESTED);
            dialog.set_close_response('no');
            dialog.connect('response', (d, id) => {
                if (id === 'yes')
                    onYes();
            });
            dialog.present(window);
        };
        const featureSwitch = (row, key, onOn = () => {}) => {
            let syncing = false;
            const show = value => {
                syncing = true;
                row.active = value;
                syncing = false;
            };
            show(settings.get_boolean(key));
            row.connect('notify::active', () => {
                if (syncing)
                    return;
                if (!row.active) {
                    settings.set_boolean(key, false);
                    return;
                }
                const turnOn = () => {
                    settings.set_string('prepare-consent', BACKEND.consent);
                    settings.set_boolean(key, true);
                    onOn();
                };
                if (consented() || externalBinary()) {
                    settings.set_boolean(key, true);
                    onOn();
                } else {
                    // Stays off until the answer is yes.
                    show(false);
                    askConsent(turnOn);
                }
            });
            settings.connect(`changed::${key}`, () => show(settings.get_boolean(key)));
        };
        featureSwitch(autoPrep, 'auto-prepare');
        featureSwitch(artistsOn, 'prepare-artists-on', () => {
            editor.commit();
            bump('prepare-request');
        });

        const copyText = text => {
            window.get_clipboard().set(text);
            window.add_toast(new Adw.Toast({title: _('Copied'), timeout: 2}));
        };
        const inline = row => {
            const spinner = new Adw.Spinner({visible: false, valign: Gtk.Align.CENTER});
            const copy = new Gtk.Button({label: _('Copy'), visible: false, valign: Gtk.Align.CENTER});
            const retry = new Gtk.Button({label: _('Try again'), visible: false, valign: Gtk.Align.CENTER});
            const cancel = new Gtk.Button({label: _('Cancel'), visible: false, valign: Gtk.Align.CENTER});
            copy.connect('clicked', () => copyText(copy._text));
            retry.connect('clicked', () => bump('prepare-retry'));
            cancel.connect('clicked', () => {
                settings.set_boolean('auto-prepare', false);
                settings.set_boolean('prepare-artists-on', false);
            });
            [spinner, copy, retry, cancel].forEach(w => row.add_suffix(w));
            return {spinner, copy, retry, cancel};
        };
        const controls = new Map([[autoPrep, inline(autoPrep)], [artistsOn, inline(artistsOn)]]);
        const subtitles = new Map([[autoPrep, autoHint], [artistsOn, artistsHint]]);

        const remove = new Adw.ActionRow({title: _('Remove prepared-song data and downloads'), subtitle: _('Deletes prepared songs, play counts and everything setup downloaded')});
        const removeGo = new Gtk.Button({label: _('Remove'), valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
        remove.add_suffix(removeGo);
        remove.visible = false;
        prep.add(remove);
        const removal = removablePaths(dataDir, cacheDir);
        removeGo.connect('clicked', () => {
            const dialog = new Adw.AlertDialog({
                heading: _('Remove prepared songs and their downloads?'),
                body: _('Songs will need preparing again, and turning this back on downloads everything again. Saved lyrics stay.'),
            });
            dialog.add_response('no', _('Keep'));
            dialog.add_response('yes', _('Remove'));
            dialog.set_response_appearance('yes', Adw.ResponseAppearance.DESTRUCTIVE);
            dialog.set_close_response('no');
            dialog.connect('response', (d, id) => {
                if (id !== 'yes')
                    return;
                settings.set_string('prepare-consent', '');
                removeGo.sensitive = false;
                remove.subtitle = _('Removing');
                try {
                    Gio.Subprocess.new(['rm', '-rf', ...removal], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE)
                        .communicate_utf8_async(null, null, (p, res) => {
                            const [, out] = p.communicate_utf8_finish(res);
                            if (closed)
                                return;
                            removeGo.sensitive = true;
                            remove.subtitle = p.get_successful() ? _('Removed') : out.trim();
                        });
                } catch (e) {
                    removeGo.sensitive = true;
                    remove.subtitle = e.message;
                }
            });
            dialog.present(window);
        });

        let closed = false;
        const readJsonFile = path => new Promise(resolve => {
            Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
                try {
                    resolve(JSON.parse(new TextDecoder().decode(f.load_contents_finish(res)[1])));
                } catch (e) {
                    resolve(null);
                }
            });
        });
        const trackNames = (path = dataDir('tracks'), any = false) => {
            const names = new Set();
            try {
                const dir = GLib.Dir.open(path, 0);
                for (let n = dir.read_name(); n; n = dir.read_name()) {
                    if (any || n.endsWith('.json'))
                        names.add(n);
                }
                dir.close();
            } catch (e) {
                // no tracks yet
            }
            return names;
        };
        const showPrep = async () => {
            const [run, status, search, results] = await Promise.all([readJsonFile(dataDir('prep-run.json')), readJsonFile(dataDir('prep-status.json')), readJsonFile(searchStatusPath()), readJsonFile(dataDir('artist-results.json'))]);
            // An entry with no reason is only waiting to try again.
            const failedSongs = (await readJsonFile(dataDir('failed.json')) ?? []).filter(i => i.reason);
            if (closed)
                return;
            const nowS = Math.floor(Date.now() / 1000);
            const walk = searchView(search, nowS, _, !!run?.paused);
            lyricsRow.subtitle = walk ? `${lyricsSource}. ${walk.text}` : lyricsSource;
            lyricsSpinner.visible = !!walk?.active;
            const external = externalBinary();
            const tracks = trackNames();
            const aliases = trackNames(dataDir('tracks', 'aliases'), true);
            const target = autoPrep.active ? autoPrep : artistsOn.active ? artistsOn : null;
            const workerAlive = run?.worker === 'worker' || (!!status?.pid && GLib.file_test(`/proc/${status.pid}`, GLib.FileTest.EXISTS));
            const view = prepView({
                run, status, search, external: !!external, consented: consented(),
                target: target === artistsOn ? 'artists' : 'auto',
                prepared: tracks.size,
                failedSongs,
                // Counted before each song, or by the extension's own check while no worker runs.
                queued: (workerAlive ? status?.queued : run?.queued) ?? 0,
                workerAlive,
                stats: artistStats(settings.get_strv('artists'), results, (a, t) => tracks.has(`${sidecarKey(a, t)}.json`) || aliasNames(a, t).some(n => aliases.has(n))),
                ready: !!external || (!!managedBinary() && run?.state === 'ready'),
                now: nowS,
            }, _);
            for (const [row, c] of controls) {
                const on = row === target;
                row.subtitle = on ? view.text : subtitles.get(row);
                row.subtitle_selectable = on && !!view.selectable;
                c.spinner.visible = on && !!view.busy;
                c.cancel.visible = on && !!view.cancel;
                c.retry.visible = on && !!view.retry;
                c.copy.visible = on && !!view.copy;
                c.copy._text = view.copy;
            }
            remove.visible = !target && ['runtime', 'tracks', 'stems'].some(p => GLib.file_test(dataDir(p), GLib.FileTest.EXISTS));
        };
        showPrep();
        const prepTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 2, () => {
            showPrep();
            return GLib.SOURCE_CONTINUE;
        });
        window.connect('close-request', () => {
            editor.commit();
            closed = true;
            GLib.source_remove(prepTimer);
            return false;
        });
        const onBattery = new Adw.SwitchRow({title: _('Keep preparing on battery'), subtitle: _('Above 30% charge. Otherwise searching and preparing pause until you plug in')});
        bind(onBattery, 'prepare-on-battery');
        prep.add(onBattery);
        const counts = new Adw.SwitchRow({title: _('Count plays per artist'), subtitle: _('Stored only on this computer. The top artists join the list above')});
        bind(counts, 'count-plays');
        prep.add(counts);
        const quality = new Adw.SwitchRow({title: _('Higher quality separation'), subtitle: _('Voc_FT instead of HTD_11k: slower, cleaner vocals')});
        quality.active = settings.get_string('prepare-quality') === 'quality';
        quality.connect('notify::active', () => settings.set_string('prepare-quality', quality.active ? 'quality' : 'fast'));
        prep.add(quality);
        const keep = new Adw.SwitchRow({title: _('Keep vocal stems'), subtitle: _('Audio is otherwise deleted once a song is done')});
        bind(keep, 'prepare-keep-stems');
        prep.add(keep);
        const cap = new Adw.SpinRow({title: _('Size cap (GB)'), digits: 1, adjustment: new Gtk.Adjustment({lower: 0.1, upper: 500, step_increment: 0.5, page_increment: 5})});
        bind(cap, 'prepare-max-gb', 'value');
        prep.add(cap);
        page.add(this._storageGroup(window, settings));
    }
}
