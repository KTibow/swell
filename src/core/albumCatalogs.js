// Fetches artists' releases in the background, one artist at a time, and keeps them for about a week, so a new release turns up by itself. Each artist's week is
// a little different, so a list added in one go doesn't come due in one go.
// Neither store needs an account. A failed ask isn't saved, so it tries again next time, and the tab falls back on lrclib's album names. Half an
// answer is kept for a day: Apple allows about 20 requests a minute, and missing one store shouldn't cost a month. YouTube Music then adds each track's
// video ID, which makes its links direct and saves prep a search.
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {USER_AGENT} from '../constants.js';
import {cacheDir, nameFraction, readJson, sha256, sleep, writeJson} from './io.js';
import {addVideos, deezerReleases, itunesReleases, mergeReleases, ytmAlbumHit, ytmTracks} from '../lib/albumCatalog.js';
import {normalize} from '../lib/matching.js';

const FRESH_MS = 7 * 24 * 3600 * 1000;
const PARTIAL_FRESH_MS = 24 * 3600 * 1000;
export const VIDEOS_STUCK_MS = 5 * 60 * 1000;
const DEEZER_GAP_MS = 150;     // Deezer allows 50 requests per 5 s
const APPLE_GAP_MS = 3200;
const YTM_GAP_MS = 400;
const YTM = 'https://music.youtube.com/youtubei/v1';
const YTM_CONTEXT = {client: {clientName: 'WEB_REMIX', clientVersion: '1.20251020.01.00', hl: 'en', gl: 'US'}};
const YTM_ALBUMS_ONLY = 'EgWKAQIYAWoMEA4QChADEAQQCRAF';
const q = encodeURIComponent;

const catalogPath = name => cacheDir('albums', `${sha256(normalize(name))}.json`);

// What's already on disk, for the artist walk: it never asks the stores itself.
export const knownReleases = async (name, c = null) => (await readJson(catalogPath(name), c))?.releases ?? [];

export class AlbumCatalogs {
    constructor(onChange) {
        this.onChange = onChange;
        this.session = new Soup.Session({user_agent: USER_AGENT, timeout: 20, max_conns_per_host: 2});
        this.state = new Map();
        this.waiting = [];
        this.running = false;
    }

    destroy() {
        this.destroyed = true;
        this.waiting = [];
        this.session.abort();
    }

    // 'looking' only while this artist's being asked about right now.
    stateOf(name) {
        return this.state.get(normalize(name)) ?? null;
    }

    // first: the tab being looked at goes ahead of the others.
    want(name, {first = false} = {}) {
        const key = normalize(name);
        if (this.state.has(key))
            return;
        if (this.waiting.includes(name)) {
            if (!first)
                return;
            this.waiting.splice(this.waiting.indexOf(name), 1);
        }
        if (first)
            this.waiting.unshift(name);
        else
            this.waiting.push(name);
        this._pump();
    }

    async _pump() {
        if (this.running)
            return;
        this.running = true;
        while (this.waiting.length && !this.destroyed) {
            const name = this.waiting.shift();
            await this._ask(name).catch(e => console.warn(`albums: ${e.message}`));
        }
        this.running = false;
    }

    // For the search: this artist's releases, fetched if they aren't known. Null if neither store answered.
    async releases(name) {
        await this._ask(name).catch(e => console.warn(`albums: ${e.message}`));
        return (await readJson(catalogPath(name)))?.releases ?? null;
    }

    async _ask(name) {
        const key = normalize(name);
        const held = await readJson(catalogPath(name));
        // Whoever was adding video IDs was stopped partway: this other process's work, or a closed window. Ask again rather than go without for a week.
        const stuck = held?.videosPending && Date.now() - held.at > VIDEOS_STUCK_MS;
        // One from before popularity was kept has none to put its songs in order by.
        if (held?.ranked && !stuck && Date.now() - held.at < (held.partial ? PARTIAL_FRESH_MS : FRESH_MS * (0.75 + nameFraction(key) / 2))) {
            // Only once per opening of the window, or the next redraw would queue it again.
            this.state.set(key, 'known');
            return;
        }
        this.state.set(key, 'looking');
        this.onChange(name);
        const lists = await Promise.all([this._deezer(name).catch(() => null), this._itunes(name).catch(() => null)]);
        if (this.destroyed)
            return;
        const answered = lists.filter(Boolean);
        if (answered.length) {
            const releases = mergeReleases(answered);
            const doc = {at: Date.now(), artist: name, ranked: true, partial: answered.length < lists.length, videosPending: true, releases};
            // The albums show as soon as they're known, and video IDs fill in behind them, with the flag on disk so any window can see it's still going.
            await writeJson(catalogPath(name), doc);
            this.state.set(key, 'known');
            this.onChange(name);
            // Stopped partway, the rest would go without video IDs for a week, and each of those songs would cost prep a search. A day, as with half an answer.
            const videosOk = await this._videos(name, releases).then(() => true, e => {
                console.warn(`videos: ${e.message}`);
                return false;
            });
            // Closed partway: videosPending stays on disk, and VIDEOS_STUCK_MS has the next asker carry on.
            if (this.destroyed)
                return;
            await writeJson(catalogPath(name), {...doc, videosPending: false, ...(videosOk ? {} : {partial: true})});
        } else {
            this.state.set(key, 'failed');
        }
        this.onChange(name);
    }

    _get(url) {
        return new Promise((resolve, reject) => {
            const msg = Soup.Message.new('GET', url);
            this.session.send_and_read_async(msg, GLib.PRIORITY_LOW, null, (s, res) => {
                try {
                    const bytes = s.send_and_read_finish(res);
                    if (msg.get_status() !== 200)
                        throw new Error(`HTTP ${msg.get_status()}`);
                    const json = JSON.parse(new TextDecoder().decode(bytes.get_data()));
                    if (json.error)
                        throw new Error('refused');
                    resolve(json);
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _post(url, body) {
        return new Promise((resolve, reject) => {
            const msg = Soup.Message.new('POST', url);
            msg.set_request_body_from_bytes('application/json', new GLib.Bytes(new TextEncoder().encode(JSON.stringify({context: YTM_CONTEXT, ...body}))));
            msg.get_request_headers().append('Origin', 'https://music.youtube.com');
            this.session.send_and_read_async(msg, GLib.PRIORITY_LOW, null, (s, res) => {
                try {
                    const bytes = s.send_and_read_finish(res);
                    if (msg.get_status() !== 200)
                        throw new Error(`HTTP ${msg.get_status()}`);
                    resolve(JSON.parse(new TextDecoder().decode(bytes.get_data())));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    async _videos(name, releases) {
        for (const r of releases) {
            if (this.destroyed)
                return;
            await sleep(YTM_GAP_MS, null);
            const found = await this._post(`${YTM}/search?prettyPrint=false`, {query: `${name} ${r.title}`, params: YTM_ALBUMS_ONLY});
            const album = ytmAlbumHit(found, r.title, name);
            if (!album)
                continue;
            await sleep(YTM_GAP_MS, null);
            addVideos(r, ytmTracks(await this._post(`${YTM}/browse?prettyPrint=false`, {browseId: album})), name);
        }
    }

    async _deezer(name) {
        const found = await this._get(`https://api.deezer.com/search/artist?q=${q(name)}`);
        const artist = found.data?.find(a => normalize(a.name) === normalize(name));
        if (!artist)
            return [];
        const albums = (await this._get(`https://api.deezer.com/artist/${artist.id}/albums?limit=200`)).data ?? [];
        const tracks = {};
        for (const a of albums) {
            await sleep(DEEZER_GAP_MS, null);
            tracks[a.id] = (await this._get(`https://api.deezer.com/album/${a.id}/tracks?limit=200`)).data ?? [];
        }
        return deezerReleases(albums, tracks);
    }

    async _itunes(name) {
        const found = await this._get(`https://itunes.apple.com/search?term=${q(name)}&entity=musicArtist&limit=10`);
        const artist = found.results?.find(a => normalize(a.artistName) === normalize(name));
        if (!artist)
            return [];
        await sleep(APPLE_GAP_MS, null);
        const songs = await this._get(`https://itunes.apple.com/lookup?id=${artist.artistId}&entity=song&limit=200`);
        await sleep(APPLE_GAP_MS, null);
        return itunesReleases(songs.results ?? [], name);
    }
}
