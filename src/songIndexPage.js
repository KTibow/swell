// The song index: a tab per artist, a header per album, each song color coded with a word, and every link for fixing its lyrics.
// Only preferences loads this. Links go to the default browser; nothing is published or changed from here, except asking for a sample search.
import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import {gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {dataDir, readJson} from './core/io.js';
import {externalBinary, managedBinary} from './core/prepSetup.js';
import {AlbumCatalogs, VIDEOS_STUCK_MS} from './core/albumCatalogs.js';
import {helperOutput} from './core/io.js';
import {hasAsks, rememberAsk} from './core/prepWork.js';
import {readSidecar} from './core/sidecar.js';
import {SongIndexData, songIndexMark} from './core/songIndexData.js';
import {ASKED_GRACE_MS, buildSongIndex, clock, findSongs, hitEvidence, lrclibName, sidecarLrc, songChip, songDetail, songLinks, songStrip, sortedHits, verdictWord} from './lib/songIndex.js';

const POLL_S = 5;
// Publishing takes a minute or two, so a click is asked about soon after it and then every so often, while this page is open.
const ASK_SOON_MS = 60 * 1000, ASK_AGAIN_MS = 2 * 60 * 1000;
const EXTENSION = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);

// A pastel card per song, with what it needs in a solid chip. Hues checked with a palette tool in both modes so neighbors stay apart under
// color blindness, and the word is always there too. Songs with nothing to do yet stay quiet, so the rest stand out.
const COLORS = {
    light: {word: ['#1baf7a', '#06281c'], line: ['#2a78d6', '#ffffff'], plain: ['#e87ba4', '#3a0c1f'], transcribed: ['#eda100', '#2e1f00'], queued: ['#6250d6', '#ffffff'], failed: ['#e34948', '#ffffff']},
    dark: {word: ['#199e70', '#ffffff'], line: ['#3987e5', '#ffffff'], plain: ['#d55181', '#ffffff'], transcribed: ['#c98500', '#1f1500'], queued: ['#9085e9', '#14103a'], failed: ['#e66767', '#2c0505']},
};

function css(dark) {
    const c = COLORS[dark ? 'dark' : 'light'];
    const tint = dark ? 0.2 : 0.14;
    // Outlined and barely tinted until it's prepared here, so what's done stands out from what could be.
    const hued = Object.entries(c).map(([id, [hex, ink]]) => `.swell-chip-${id} { background-color: ${hex}; color: ${ink}; }
.swell-card-${id} { background-color: alpha(${hex}, ${tint}); }
.swell-card-outline.swell-card-${id} { background-color: alpha(${hex}, ${tint * 0.3}); }
.swell-chip-outline.swell-chip-${id} { background-color: transparent; color: @window_fg_color; box-shadow: inset 0 0 0 1.5px ${hex}; }`).join('\n');
    return `${hued}
.swell-chip-instrumental, .swell-chip-prepared { background-color: alpha(@window_fg_color, 0.55); color: @window_bg_color; }
.swell-card-instrumental, .swell-card-prepared { background-color: alpha(@window_fg_color, 0.09); }
.swell-chip-none { background-color: alpha(@window_fg_color, 0.1); }
.swell-card-none { background-color: alpha(@window_fg_color, 0.035); }
.swell-chip-outline { background-color: transparent; color: @window_fg_color; }
.swell-chip { padding: 1px 8px; border-radius: 99px; font-size: 0.82em; font-weight: 600; }
.swell-card { padding: 9px 12px; border-radius: 10px; }
.swell-pill { padding: 2px 9px; min-height: 22px; border-radius: 99px; font-size: 0.86em; font-weight: normal; background-color: alpha(@window_fg_color, 0.09); color: @window_fg_color; text-decoration: none; box-shadow: none; }
.swell-pill:hover { background-color: alpha(@window_fg_color, 0.17); }
.swell-pill:active { background-color: alpha(@window_fg_color, 0.24); }
.swell-pill:visited { color: @window_fg_color; }
.swell-pill label { text-decoration: none; }
.swell-pill-primary, .swell-pill-primary:visited { background-color: @accent_bg_color; color: @accent_fg_color; font-weight: 600; }
.swell-split button, .swell-more button { padding: 2px 9px; min-height: 22px; font-size: 0.86em; font-weight: normal; background-color: alpha(@window_fg_color, 0.09); color: @window_fg_color; box-shadow: none; }
.swell-split > button { border-radius: 99px 0 0 99px; }
.swell-split > menubutton > button { border-radius: 0 99px 99px 0; padding: 2px 6px; }
.swell-more button { border-radius: 99px; }
.swell-split button:hover, .swell-more button:hover { background-color: alpha(@window_fg_color, 0.17); }
.swell-dropdown link, .swell-dropdown button { color: @window_fg_color; text-decoration: none; font-weight: normal; }
.swell-pill-primary:hover { background-color: mix(@accent_bg_color, @accent_fg_color, 0.14); }
.swell-action { padding: 1px 8px; min-height: 22px; font-size: 0.9em; }
.swell-verdict { padding: 0 6px; border-radius: 99px; font-size: 0.78em; box-shadow: inset 0 0 0 1px alpha(currentColor, 0.45); }
.swell-verdict-STRONG { background-color: alpha(@window_fg_color, 0.85); color: @window_bg_color; font-weight: 600; box-shadow: none; }
.swell-verdict-WEAK { opacity: 0.6; box-shadow: none; }
.swell-strip { background-color: alpha(@window_fg_color, 0.1); color: ${dark ? '#f5c211' : '#efac00'}; border-radius: 3px; }
.swell-strip-wrong { color: @red_2; }
.swell-tab-count { font-size: 0.85em; }
`;
}

function loadCss() {
    const provider = new Gtk.CssProvider();
    const styles = Adw.StyleManager.get_default();
    const apply = () => provider.load_from_string(css(styles.dark));
    apply();
    styles.connect('notify::dark', apply);
    const display = Gdk.Display.get_default();
    Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
    const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
    Gtk.IconTheme.get_for_display(display).add_search_path(`${here}/icons`);
}

const dim = (text, extra = {}) => new Gtk.Label({label: text, xalign: 0, css_classes: ['dim-label', 'caption'], wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, ...extra});

const ICONS = {lrclibup: 'document-send-symbolic', lrclib: 'text-x-generic-symbolic', youtube: 'swell-youtube-symbolic', music: 'swell-youtubemusic-symbolic', 'youtube-search': 'system-search-symbolic', genius: 'swell-genius-symbolic'};

function pillBody(icon, label) {
    const box = new Gtk.Box({spacing: 5});
    box.append(new Gtk.Image({icon_name: icon, pixel_size: 14}));
    box.append(new Gtk.Label({label, ellipsize: Pango.EllipsizeMode.END}));
    return box;
}

const pillClasses = primary => (primary ? ['swell-pill', 'swell-pill-primary'] : ['swell-pill']);

// A real link: it opens in the default browser, and right click offers to copy the address.
const linkPill = (icon, label, uri, {primary = false, tooltip = null} = {}) =>
    new Gtk.LinkButton({uri, child: pillBody(icon, label), css_classes: pillClasses(primary), ...(tooltip ? {tooltip_text: tooltip} : {})});

function actionPill(icon, label, onClick, {primary = false, tooltip = null} = {}) {
    const button = new Gtk.Button({child: pillBody(icon, label), css_classes: pillClasses(primary), ...(tooltip ? {tooltip_text: tooltip} : {})});
    button.connect('clicked', onClick);
    return button;
}

// A dropdown's items. Each closes the dropdown when it's used.
function dropdown(items) {
    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 2});
    const popover = new Gtk.Popover({child: box, css_classes: ['swell-dropdown']});
    for (const it of items) {
        const body = pillBody(it.icon, it.label);
        const button = it.uri ? new Gtk.LinkButton({uri: it.uri, child: body, css_classes: ['flat']}) : new Gtk.Button({child: body, css_classes: ['flat'], ...(it.tooltip ? {tooltip_text: it.tooltip} : {})});
        if (it.uri) {
            button.connect('activate-link', () => {
                popover.popdown();
                return false;
            });
        } else {
            button.connect('clicked', () => {
                popover.popdown();
                it.onClick();
            });
        }
        box.append(button);
    }
    return popover;
}

function splitPill(window, icon, label, uri, items) {
    const button = new Adw.SplitButton({child: pillBody(icon, label), css_classes: ['swell-split'], tooltip_text: uri, dropdown_tooltip: _('Other ways to open it'), popover: dropdown(items)});
    button.connect('clicked', () => new Gtk.UriLauncher({uri}).launch(window, null, (l, res) => {
        try {
            l.launch_finish(res);
        } catch (e) {
            console.warn(`open link: ${e.message}`);
        }
    }));
    return button;
}

const pillRow = () => new Adw.WrapBox({child_spacing: 5, line_spacing: 5, margin_top: 3});

// The length of the song: bare where nobody sings, faintly tinted where the lines were heard, and yellow or red where they may be off. Even a short one of
// those is wide enough to see.
function strip({sung, unsure, wrong}, length) {
    const area = new Gtk.DrawingArea({content_height: 6, margin_top: 4, css_classes: ['swell-strip', ...(wrong ? ['swell-strip-wrong'] : [])], overflow: Gtk.Overflow.HIDDEN, accessible_role: Gtk.AccessibleRole.IMG});
    area.update_property([Gtk.AccessibleProperty.LABEL], [_('Timing may be off at %s').replace('%s', unsure.map(s => s.map(clock).join('–')).join(', '))]);
    area.set_draw_func((a, cr, width, height) => {
        const quiet = a.get_parent().get_color();
        quiet.alpha = Adw.StyleManager.get_default().dark ? 0.2 : 0.1;
        for (const [stretches, color, least] of [[sung, quiet, 0], [unsure, a.get_color(), 4]]) {
            Gdk.cairo_set_source_rgba(cr, color);
            for (const [from, to] of stretches)
                cr.rectangle(Math.min(from / length * width, width - least), 0, Math.max((to - from) / length * width, least), height);
            cr.fill();
        }
        cr.$dispose();
    });
    return area;
}

function hitRow(hit) {
    const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 2, margin_top: 4});
    const top = pillRow();
    top.append(new Gtk.Label({label: verdictWord(hit.verdict, _), css_classes: ['swell-verdict', `swell-verdict-${hit.verdict}`], valign: Gtk.Align.CENTER}));
    top.append(linkPill('audio-x-generic-symbolic', hit.name, hit.url, {tooltip: _('Listen on Splice')}));
    if (hit.pack_url)
        top.append(linkPill('folder-music-symbolic', hit.pack, hit.pack_url, {tooltip: _('The pack on Splice')}));
    box.append(top);
    const more = hit.variants === 1 ? _('1 other export of this take') : hit.variants ? _('%s other exports of this take').replace('%s', String(hit.variants)) : '';
    box.append(dim([hitEvidence(hit, _), more].filter(Boolean).join(' · ')));
    return box;
}

export class SongIndexPage {
    constructor(window, settings) {
        this.window = window;
        this.settings = settings;
        this.data = new SongIndexData(settings);
        this.catalogs = new AlbumCatalogs(name => this._albumsMoved(name));
        this.selected = null;
        this.mark = null;
        this.askedFor = new Set();
        this.found = [];
        // This artist's cards by song, so that typing only makes the ones that aren't there yet.
        this.cards = new Map();
        loadCss();
        this._build();
    }

    get page() {
        return this.navPage;
    }

    _build() {
        this.navPage = new Adw.NavigationPage({title: _('Songs'), tag: 'songs'});
        const view = new Adw.ToolbarView();
        view.add_top_bar(new Adw.HeaderBar());
        this.navPage.set_child(view);

        this.body = new Gtk.Box();
        view.set_content(this.body);

        const side = this.side = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, width_request: 230, hexpand: false});
        this.filter = new Gtk.SearchEntry({placeholder_text: _('Find an artist or song'), margin_start: 8, margin_end: 8, margin_top: 8, margin_bottom: 4});
        side.append(this.filter);
        this.tabs = new Gtk.ListBox({css_classes: ['navigation-sidebar'], selection_mode: Gtk.SelectionMode.SINGLE});
        this.tabs.set_filter_func(row => this.found.some(a => a.name === row._name));
        this.filter.connect('search-changed', () => this._search());
        this.tabs.connect('row-selected', (l, row) => {
            if (row && row._name !== this.selected) {
                this.selected = row._name;
                this.cards.clear();
                this._showArtist();
            }
        });
        side.append(new Gtk.ScrolledWindow({child: this.tabs, vexpand: true, hscrollbar_policy: Gtk.PolicyType.NEVER}));
        this.countingNote = dim(_('Counting plays is off, so artists you only played aren\'t here. It\'s under Lyrics and songs.'), {margin_start: 12, margin_end: 12, margin_top: 6, margin_bottom: 8, max_width_chars: 30});
        side.append(this.countingNote);
        this.body.append(side);
        this.sep = new Gtk.Separator({orientation: Gtk.Orientation.VERTICAL});
        this.body.append(this.sep);

        this.content = new Gtk.ScrolledWindow({hexpand: true, vexpand: true, hscrollbar_policy: Gtk.PolicyType.NEVER});
        this.body.append(this.content);

        this.navPage.connect('showing', () => {
            this.reload();
            this._poll();
            this._askClicked();
        });
        // Coming back from the browser is when a publish has most likely just happened.
        this.window.connect('notify::is-active', () => {
            if (this.window.is_active && this.askAt)
                this._askClicked();
        });
        this.navPage.connect('shown', () => this.window.set_focus(null));
        this.navPage.connect('hidden', () => this._stopPoll());
        this.window.connect('close-request', () => {
            this._stopPoll();
            this.catalogs.destroy();
            return false;
        });
    }

    _poll() {
        this._stopPoll();
        this.timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, POLL_S, () => {
            // One at a time: with a search on there's something new every time, and a long list can take longer than this to read.
            if (!this.polling)
                this.polling = songIndexMark().then(mark => (this.timer && mark !== this.mark ? this.reload() : null)).finally(() => {
                    this.polling = null;
                });
            if (this.askAt && Date.now() >= this.askAt)
                this._askClicked();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // What this finds lands in the lyrics store, which the poll sees.
    async _askClicked() {
        this.askAt = await hasAsks() ? Date.now() + ASK_AGAIN_MS : 0;
        if (this.askAt)
            await helperOutput(EXTENSION, 'lyrics-tool.js', ['ask-clicked']).catch(() => {});
    }

    _stopPoll() {
        if (this.timer)
            GLib.source_remove(this.timer);
        this.timer = 0;
    }

    async reload() {
        this.mark = await songIndexMark();
        await this._read();
        this.countingNote.visible = !this.raw.counting;
        this._showTabs();
        for (const a of this.index.artists)
            this.catalogs.want(a.name);
    }

    // Songs lrclib hasn't been asked about get asked about now, not at the next check hours from now. Once each: if that didn't settle one, the page says so.
    async _read() {
        this.raw = {...await this.data.load(), asked: this.askedAt};
        this._sort();
        const fresh = this.index.artists.flatMap(a => a.waiting).filter(s => !this.askedFor.has(s));
        if (!fresh.length || this.raw.run?.paused)
            return;
        fresh.forEach(s => this.askedFor.add(s));
        // Each does nothing when the other one is the one to do it.
        for (const key of ['prefetch-request', 'prepare-request'])
            this.settings.set_uint(key, this.settings.get_uint(key) + 1);
        this.raw.asked = this.askedAt = Date.now();
        // If nothing's come of it by then, the next poll shows that.
        setTimeout(() => {
            this.mark = null;
        }, ASKED_GRACE_MS);
        this._sort();
    }

    _sort() {
        this.index = buildSongIndex(this.raw);
        this.found = findSongs(this.index.artists, this.filter.text);
    }

    // Stays on the artist who's open for as long as they have a match, and then goes to one who does, an artist's name before a song's. With no match it stays too.
    _searchPick() {
        const {found} = this;
        return found.find(a => a.name === this.selected) ?? found.find(a => a.named) ?? found[0] ?? this.index.artists.find(a => a.name === this.selected) ?? this.index.artists[0];
    }

    _search() {
        if (!this.index?.artists.length)
            return;
        const text = this.filter.text.trim();
        // Back where the list was, once the box is empty again.
        if (text && !this.before)
            this.before = {name: this.selected, at: this.content.vadjustment.value};
        this.found = findSongs(this.index.artists, text);
        this.tabs.invalidate_filter();
        this._updateRows();
        const {name} = this._searchPick(), songs = this._songsShown();
        if (name !== this.selected)
            this.tabs.select_row(this._rowOf(name));
        else if (!songs.length || songs.length !== this.shown.length || songs.some((s, i) => s !== this.shown[i]))
            this._showArtist();
        if (!text) {
            if (this.before?.name === this.selected)
                this._scrollTo(this.before.at);
            this.before = null;
        }
    }

    _songsShown() {
        return this.found.find(a => a.name === this.selected)?.albums.flatMap(a => a.songs) ?? [];
    }

    // Once what was just put there has been laid out.
    _scrollTo(at) {
        GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this.content.vadjustment.value = at;
            return GLib.SOURCE_REMOVE;
        });
    }

    _rowOf(name) {
        let row = this.tabs.get_first_child();
        while (row && row._name !== name)
            row = row.get_next_sibling();
        return row;
    }

    // The tab on screen redraws. Any other only needs its row to catch up, or the page would jump around while reading.
    async _albumsMoved(name) {
        if (name === this.selected) {
            this.reload();
            return;
        }
        await this._read();
        this._updateRows();
    }

    _busy(artist) {
        return artist.busy || this.catalogs.stateOf(artist.name) === 'looking' || Date.now() - (artist.videosAt ?? 0) < VIDEOS_STUCK_MS;
    }

    _updateRows() {
        for (let row = this.tabs.get_first_child(); row; row = row.get_next_sibling()) {
            const a = this.found.find(x => x.name === row._name);
            if (!a)
                continue;
            const busy = this._busy(a);
            row._spinner.visible = busy;
            row._count.visible = !busy;
            row._count.label = String(a.count);
        }
    }

    _showTabs() {
        const {artists} = this.index;
        this.side.visible = this.sep.visible = artists.length > 0;
        for (let row = this.tabs.get_first_child(); row;) {
            const next = row.get_next_sibling();
            this.tabs.remove(row);
            row = next;
        }
        if (!artists.length) {
            this.content.set_child(new Adw.StatusPage({
                icon_name: 'audio-x-generic-symbolic', title: _('No artists yet'),
                description: _('List your artists in Settings under Lyrics and songs, or turn on Count plays or Prepare songs I play. Artists show up here once there\'s something on this computer about them.'),
            }));
            return;
        }
        for (const a of artists) {
            const row = new Gtk.ListBoxRow();
            row._name = a.name;
            const box = new Gtk.Box({spacing: 8});
            box.append(new Gtk.Label({label: a.name, xalign: 0, hexpand: true, ellipsize: Pango.EllipsizeMode.END, tooltip_text: a.name}));
            row._count = new Gtk.Label({label: String(a.count), css_classes: ['dim-label', 'swell-tab-count']});
            row._spinner = new Adw.Spinner({width_request: 14, height_request: 14, tooltip_text: _('Still looking for this artist\'s songs and albums')});
            box.append(row._count);
            box.append(row._spinner);
            row.set_child(box);
            this.tabs.append(row);
        }
        this._updateRows();
        this.cards.clear();
        const pick = this._rowOf(this._searchPick().name);
        const keep = this.content.vadjustment.value;
        if (pick._name === this.selected) {
            this.tabs.select_row(pick);
            this._showArtist();
            this._scrollTo(keep);
        } else {
            this.tabs.select_row(pick);
        }
    }

    _showArtist() {
        const artist = this.found.find(a => a.name === this.selected);
        this.shown = this._songsShown();
        if (!artist) {
            this.content.set_child(new Adw.StatusPage({icon_name: 'system-search-symbolic', title: _('Nothing found'), description: _('No artist or song here goes by that.')}));
            return;
        }
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 14, margin_start: 18, margin_end: 18, margin_top: 14, margin_bottom: 24});
        box.append(new Gtk.Label({label: artist.name, xalign: 0, css_classes: ['title-2'], wrap: true}));
        this.catalogs.want(artist.name, {first: true});
        if (!artist.count && artist.notComing !== 'unread') {
            box.append(new Adw.StatusPage({
                icon_name: 'folder-music-symbolic', title: _('No songs here yet'),
                description: artist.listed ? _('Deezer, Apple and lrclib don\'t list anything under this name so far.') : _('Add this artist to your list in Settings to list their songs.'),
            }));
        }
        const why = {
            unlisted: _('What isn\'t prepared here isn\'t coming: this artist isn\'t on your list in Settings.'),
            off: _('What isn\'t prepared here isn\'t coming: Prepare my artists is off in Settings, under Lyrics and songs.'),
            unread: _('Couldn\'t read which songs are coming up. Trying again in a moment.'),
        }[artist.notComing];
        if (why)
            box.append(dim(why));
        for (const album of artist.albums) {
            const head = new Gtk.Box({spacing: 8, margin_top: 4});
            head.append(new Gtk.Label({label: album.name ?? (album.kind === 'singles' ? _('Singles') : _('Other songs')), xalign: 0, css_classes: ['heading'], wrap: true}));
            if (album.kind === 'ep')
                head.append(new Gtk.Label({label: _('EP'), css_classes: ['dim-label', 'caption'], valign: Gtk.Align.BASELINE}));
            if (album.year)
                head.append(new Gtk.Label({label: String(album.year), css_classes: ['dim-label', 'swell-tab-count'], valign: Gtk.Align.BASELINE}));
            head.append(new Gtk.Label({label: String(album.songs.length), css_classes: ['dim-label', 'swell-tab-count'], valign: Gtk.Align.BASELINE}));
            box.append(head);
            const list = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6});
            for (const song of album.songs)
                list.append(this._cardOf(song, artist));
            box.append(list);
        }
        this.content.set_child(box);
        this.content.vadjustment.value = 0;
    }

    _cardOf(song, artist) {
        const card = this.cards.get(song) ?? this._songCard(song, artist);
        this.cards.set(song, card);
        card.get_parent()?.remove(card);
        return card;
    }

    _songCard(song, artist) {
        const state = songChip(song, _);
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 3, css_classes: ['swell-card', `swell-card-${state.color}`, ...(state.solid ? [] : ['swell-card-outline'])]});

        const top = new Gtk.Box({spacing: 8});
        top.append(new Gtk.Label({label: song.listing?.title ?? song.title, xalign: 0, ellipsize: Pango.EllipsizeMode.END, tooltip_text: song.title, css_classes: ['heading']}));
        const shown = song.listing?.artist ?? song.artist;
        if (song.albumNote)
            top.append(new Gtk.Label({label: song.albumNote, xalign: 0, ellipsize: Pango.EllipsizeMode.END, css_classes: ['dim-label', 'caption']}));
        if (shown.toLowerCase() !== artist.name.toLowerCase())
            top.append(new Gtk.Label({label: shown, xalign: 0, hexpand: false, ellipsize: Pango.EllipsizeMode.END, css_classes: ['dim-label', 'caption']}));
        top.append(new Gtk.Box({hexpand: true}));
        if (song.duration)
            top.append(new Gtk.Label({label: clock(song.duration), css_classes: ['dim-label', 'caption', 'numeric']}));
        if (state.busy)
            top.append(new Adw.Spinner({width_request: 14, height_request: 14, valign: Gtk.Align.CENTER}));
        top.append(new Gtk.Label({label: state.word, css_classes: ['swell-chip', `swell-chip-${state.color}`, ...(state.solid ? [] : ['swell-chip-outline'])], valign: Gtk.Align.CENTER, ...(song.sidecar ? {tooltip_text: _('Prepared here')} : {})}));
        box.append(top);

        const timing = songStrip(song);
        if (timing && song.sidecar.duration)
            box.append(strip(timing, song.sidecar.duration));
        const detail = songDetail(song, _);
        if (detail)
            box.append(dim(detail, {selectable: !!song.failed || song.state === 'noaudio'}));

        const links = Object.fromEntries(songLinks(song, _).map(l => [l.id, {...l, icon: ICONS[l.id]}]));
        const row = pillRow();
        if (song.failed)
            row.append(actionPill('view-refresh-symbolic', _('Try again'), () => this.settings.set_uint('prepare-retry', this.settings.get_uint('prepare-retry') + 1), {primary: true, tooltip: _('Tries every failed song again')}));
        const publish = linkPill(links.lrclibup.icon, links.lrclibup.label, links.lrclibup.uri, {primary: state.act});
        publish.connect('activate-link', () => {
            const {artist, title} = lrclibName(song);
            rememberAsk(this.selected, {artist, title, duration: song.duration}).catch(() => {});
            this.askAt = Date.now() + ASK_SOON_MS;
            return false;
        });
        row.append(publish);
        row.append(splitPill(this.window, links.youtube.icon, links.youtube.label, links.youtube.uri, [links.music, links['youtube-search']].filter(Boolean)));
        const more = [links.lrclib, links.genius].filter(Boolean);
        if (song.sidecar?.hasLyrics)
            more.push({icon: 'edit-copy-symbolic', label: _('Copy LRC'), tooltip: _('The timed lines, for pasting into the synced box on lrclibup'), onClick: () => this._copyLrc(song)});
        row.append(new Gtk.MenuButton({child: pillBody('view-more-symbolic', _('More')), css_classes: ['swell-more'], popover: dropdown(more)}));
        box.append(row);
        if (song.sidecar && !song.sidecar.instrumental)
            this._samples(box, song);
        return box;
    }

    async _copyLrc(song) {
        const lrc = sidecarLrc(await readSidecar(dataDir('tracks', song.sidecar.file), null, {analysis: false}));
        if (lrc)
            this.window.get_clipboard().set(lrc);
        this.window.add_toast(new Adw.Toast({title: lrc ? _('Copied') : _('No timed lines in this one'), timeout: 2}));
    }

    _samples(box, song) {
        const samples = song.sidecar.samples;
        const hits = sortedHits(samples);
        const sure = hits.filter(h => h.verdict !== 'WEAK'), weak = hits.filter(h => h.verdict === 'WEAK');
        for (const h of sure)
            box.append(hitRow(h));
        if (weak.length) {
            const inner = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL});
            weak.forEach(h => inner.append(hitRow(h)));
            const count = weak.length === 1 ? _('1 weak match, likely chance') : _('%s weak matches, likely chance').replace('%s', String(weak.length));
            box.append(new Gtk.Expander({label: sure.length ? count : `${_('No confident match.')} ${count}`, child: inner, css_classes: ['caption']}));
        }
        if (samples && !hits.length)
            box.append(dim(_('No samples found'), {tooltip_text: _('Phrases under about 5 s, and chops of a note or two, can\'t be found.')}));
        if (song.sampleQueued) {
            const waiting = new Gtk.Box({spacing: 6, margin_top: 3});
            waiting.append(new Adw.Spinner({width_request: 12, height_request: 12}));
            waiting.append(dim(_('Sample search queued')));
            box.append(waiting);
            return;
        }
        if (song.sampleFailed)
            box.append(dim(_('Sample search failed: %s').replace('%s', song.sampleFailed.reason ?? ''), {selectable: true}));
        if (!samples)
            box.append(this._findSamples(song));
    }

    _findSamples(song) {
        const kept = GLib.file_test(dataDir('stems', `${song.sidecar.file.slice(0, -5)}.vocals.flac`), GLib.FileTest.EXISTS);
        const tool = !!(externalBinary() || managedBinary());
        const row = new Gtk.Box({spacing: 8});
        const go = new Gtk.Button({label: _('Find samples'), css_classes: ['swell-action'], valign: Gtk.Align.CENTER, sensitive: tool});
        row.append(go);
        const index = this.raw.sampleIndex ? '' : _('Downloads the sample index first, 27 MB, once.') + ' ';
        const note = index + (kept ? _('Uses the vocal stem you kept') : _('The audio isn\'t kept, so this downloads and separates it again: minutes of CPU'));
        row.append(dim(!tool ? _('Needs prepared songs set up, under Lyrics and songs') : note, {hexpand: true}));
        go.connect('clicked', () => {
            const path = dataDir('tracks', song.sidecar.file);
            const asked = this.settings.get_strv('find-samples');
            if (!asked.includes(path))
                this.settings.set_strv('find-samples', [...asked, path]);
            go.sensitive = false;
            go.label = _('Asked');
        });
        return row;
    }
}
