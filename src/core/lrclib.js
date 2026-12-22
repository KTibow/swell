// lrclib.net client. One request at a time with a gap between them, per their docs; Retry-After is honoured.
// A result is {kind: 'ok', json} | {kind: 'notfound'} | {kind: 'fail', retryAfterMs}.
// Only 'ok' and 'notfound' say anything about the song. 'fail' must never turn into a fallback or a cached miss.
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {USER_AGENT} from '../constants.js';

const BASE = 'https://lrclib.net/api';
const GAP_MS = 350;

export class LrclibClient {
    constructor(base = null) {
        this.base = base || BASE;
        this.session = new Soup.Session({user_agent: USER_AGENT, timeout: 12, max_conns_per_host: 2});
        this.queue = [];
        this.busy = false;
        this.notBefore = 0;
        this.timer = 0;
        this.destroyed = false;
    }

    destroy() {
        this.destroyed = true;
        if (this.timer)
            GLib.source_remove(this.timer);
        this.timer = 0;
        for (const item of this.queue)
            item.resolve({kind: 'fail', retryAfterMs: 0});
        this.queue = [];
        this.session.abort();
    }

    // background requests wait until no foreground request wants the slot.
    request(path, params, {background = false, cancellable = null} = {}) {
        return new Promise(resolve => {
            const item = {path, params, cancellable, resolve};
            if (background) {
                this.queue.push(item);
            } else {
                const firstBg = this.queue.findIndex(q => q.background);
                this.queue.splice(firstBg < 0 ? this.queue.length : firstBg, 0, item);
            }
            item.background = background;
            this._pump();
        });
    }

    _pump() {
        if (this.busy || this.timer || this.destroyed || !this.queue.length)
            return;
        const wait = Math.ceil((this.notBefore - GLib.get_monotonic_time()) / 1000);
        if (wait > 0) {
            this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
                this.timer = 0;
                this._pump();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        const item = this.queue.shift();
        if (item.cancellable?.is_cancelled()) {
            item.resolve({kind: 'cancelled'});
            this._pump();
            return;
        }
        this.busy = true;
        this._send(item).then(r => {
            this.busy = false;
            item.resolve(r);
            this.notBefore = Math.max(this.notBefore, GLib.get_monotonic_time() + GAP_MS * 1000);
            this._pump();
        });
    }

    _send({path, params, cancellable}) {
        return new Promise(resolve => {
            const qs = Object.entries(params)
                .filter(([, v]) => v !== null && v !== undefined && v !== '')
                .map(([k, v]) => `${k}=${GLib.Uri.escape_string(String(v), null, false)}`)
                .join('&');
            const msg = Soup.Message.new('GET', `${this.base}${path}?${qs}`);
            if (!msg) {
                resolve({kind: 'fail', retryAfterMs: 0});
                return;
            }
            this.session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                try {
                    const bytes = s.send_and_read_finish(res);
                    resolve(this._classify(msg, bytes));
                } catch (e) {
                    resolve(cancellable?.is_cancelled() ? {kind: 'cancelled'} : {kind: 'fail', retryAfterMs: 0});
                }
            });
        });
    }

    _classify(msg, bytes) {
        const code = msg.get_status();
        if (code === 200) {
            try {
                return {kind: 'ok', json: JSON.parse(new TextDecoder().decode(bytes.toArray()))};
            } catch (e) {
                return {kind: 'fail', retryAfterMs: 0};   // an edge error page dressed as a 200
            }
        }
        if (code === 404) {
            // Only lrclib's own answer means "no such track". An edge or routing 404 says nothing about the song.
            try {
                if (JSON.parse(new TextDecoder().decode(bytes.toArray())).name === 'TrackNotFound')
                    return {kind: 'notfound'};
            } catch (e) {
                // fall through
            }
            return {kind: 'fail', retryAfterMs: 0};
        }
        const ra = parseFloat(msg.get_response_headers().get_one('Retry-After') ?? '');
        const retryAfterMs = Number.isFinite(ra) ? ra * 1000 * (1 + Math.random() * 0.3) : 0;
        if (retryAfterMs > 0)
            this.notBefore = GLib.get_monotonic_time() + retryAfterMs * 1000;
        return {kind: 'fail', retryAfterMs};
    }

    get(params, opts) {
        return this.request('/get', params, opts);
    }

    search(params, opts) {
        return this.request('/search', params, opts);
    }
}
