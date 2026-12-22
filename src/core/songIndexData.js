// Reads what the song index shows. Everything's already on disk: nothing here asks the network or runs anything. See albumCatalogs.js for that.
import GLib from 'gi://GLib';
import {dataDir, helperOutput, listNames, prepSources, readJson} from './io.js';
import {searchStatusPath} from './prefetch.js';
import {readSidecar, sidecarChanged} from './sidecar.js';
import {preparedArtists} from '../lib/artistList.js';
import {lineState, searchRunning, summarizeSidecar} from '../lib/songIndex.js';

const EXTENSION = GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));

// Each song is read once and only read again when it changes.
export class SongIndexData {
    constructor(settings) {
        this.settings = settings;
        this.sidecars = new Map();
    }

    async _sidecars() {
        const names = (await listNames(dataDir('tracks'))).filter(n => n.endsWith('.json'));
        const out = [];
        for (const file of names) {
            const path = dataDir('tracks', file);
            const at = await sidecarChanged(path);
            let held = this.sidecars.get(file);
            if (!held || held.at !== at) {
                held = {at, summary: summarizeSidecar(await readSidecar(path, null, {analysis: false}), file)};
                this.sidecars.set(file, held);
            }
            if (held.summary)
                out.push(held.summary);
        }
        return out;
    }

    // The worker's own list, in its own process since it reads a lot of small files. Only asked again once something it depends on has changed.
    async _work() {
        const mark = JSON.stringify([await prepSources(), this.settings.get_strv('artists'), this.settings.get_boolean('prepare-artists-on'), this.settings.get_boolean('count-plays')]);
        if (mark !== this.workMark) {
            const out = await helperOutput(EXTENSION, 'lyrics-tool.js', ['next', '--all']).catch(e => e.message);
            try {
                this.work = JSON.parse(out);
                this.workMark = mark;
            } catch (e) {
                // The page says so, and the next look tries again.
                console.warn(`swell: can't read what's next to prepare: ${out.slice(0, 200) || 'it said nothing'}`);
                this.workMark = null;
                this.work = {songs: [], tabs: this.settings.get_strv('artists').map(name => ({name})), ...this.work, unread: true};
            }
        }
        return this.work;
    }

    async load() {
        const [work, status, plays, indexed, run, search] = await Promise.all([
            this._work(), readJson(dataDir('prep-status.json')), readJson(dataDir('plays.json')), readJson(dataDir('sample-index', 'manifest.json')),
            readJson(dataDir('prep-run.json')), readJson(searchStatusPath()),
        ]);
        return {
            listed: this.settings.get_strv('artists'), counting: this.settings.get_boolean('count-plays'), preparing: this.settings.get_boolean('prepare-artists-on'), searched: preparedArtists(this.settings, plays),
            tabs: work.tabs, songs: work.songs, unread: !!work.unread, sidecars: await this._sidecars(), status, run, sampleIndex: !!indexed, search,
        };
    }
}

// Cheap enough to ask every few seconds: whether anything the index shows has moved.
export async function songIndexMark() {
    const [failed, status, run, sources] = await Promise.all([readJson(dataDir('failed.json')), readJson(dataDir('prep-status.json')), readJson(dataDir('prep-run.json')), prepSources()]);
    const search = await readJson(searchStatusPath());
    return JSON.stringify([sources, failed?.length, status?.current, status?.stage, search?.state, search?.artist, searchRunning(search), run?.search, run?.lyrics, run?.paused, lineState(run, status)]);
}
