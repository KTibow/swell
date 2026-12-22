// mpris:artUrl -> a local file the UI can show, plus the background's colours and what the accent is picked from.
//
// Players give file://, data: or http(s) URLs. Remote ones are downloaded once to the cache: that request goes to
// whatever host the player named, as docs/DETAILS.md says under Privacy.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Soup from 'gi://Soup?version=3.0';
import {USER_AGENT} from '../constants.js';
import {cacheDir, isCancelled, loadBytes, sha256, writeBytes} from './io.js';
import {analyse, bands, coverHues} from '../lib/palette.js';

const MAX_ART_BYTES = 8 * 1024 * 1024;
const sha256Bytes = b => GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, new GLib.Bytes(b));

export class ArtLoader {
    constructor() {
        this.session = new Soup.Session({user_agent: USER_AGENT, timeout: 10});
        this.cancellable = null;
    }

    destroy() {
        this.cancellable?.cancel();
        this.session.abort();
    }

    // resolves {uri, bands, analysis} or null. uri is always our own validated copy: browsers keep art in temp files that
    // can disappear while the track still plays, and St shows a dead background-image as nothing at all.
    async load(url) {
        this.cancellable?.cancel();
        const c = new Gio.Cancellable();
        this.cancellable = c;
        if (!url)
            return null;
        try {
            const bytes = await this._fetchBytes(url, c);
            if (!bytes || !bytes.length || bytes.length > MAX_ART_BYTES || c.is_cancelled())
                return null;
            // Decoding comes first: what can't be decoded never reaches the card.
            const colours = await this._analyse(bytes, c);
            const path = cacheDir('art', sha256Bytes(bytes));
            const f = Gio.File.new_for_path(path);
            await writeBytes(path, bytes, c);
            return c.is_cancelled() ? null : {uri: f.get_uri(), ...colours};
        } catch (e) {
            if (!isCancelled(e))
                console.debug(`art: ${e.message}`);
            return null;
        }
    }

    async _fetchBytes(url, c) {
        if (url.startsWith('file://'))
            return loadBytes(Gio.File.new_for_uri(url).get_path(), c);
        if (url.startsWith('/'))
            return loadBytes(url, c);
        if (url.startsWith('data:')) {
            const comma = url.indexOf(',');
            return comma > 0 && url.slice(0, comma).includes('base64') ? GLib.base64_decode(url.slice(comma + 1)) : null;
        }
        if (!/^https?:/i.test(url))
            return null;
        // A remote URL is fetched once.
        const memo = cacheDir('art-url', sha256(url));
        const known = await loadBytes(memo, c).catch(e => {
            if (isCancelled(e))
                throw e;
            return null;
        });
        if (known?.length)
            return known;
        const msg = Soup.Message.new('GET', url);
        if (!msg)
            return null;
        const body = await new Promise((resolve, reject) => {
            this.session.send_and_read_async(msg, GLib.PRIORITY_LOW, c, (s, res) => {
                try {
                    resolve(s.send_and_read_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        if (msg.get_status() !== 200)
            return null;
        const bytes = body.toArray();
        if (bytes.length && bytes.length <= MAX_ART_BYTES)
            await writeBytes(memo, bytes, c);
        return bytes;
    }

    async _analyse(bytes, c) {
        const stream = Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(bytes));
        const pix = await new Promise((resolve, reject) => {
            // Decoded on a worker thread by GdkPixbuf. 16:9 thumbnails carry the art in the middle: crop after.
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 128, 128, true, c, (s, res) => {
                try {
                    resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        const w = pix.get_width(), h = pix.get_height(), s = Math.min(w, h);
        const square = pix.new_subpixbuf(Math.floor((w - s) / 2), Math.floor((h - s) / 2), s, s);
        const small = square.scale_simple(64, 64, GdkPixbuf.InterpType.BILINEAR);
        // About 10 ms of looking for hues and 2 of clusters. Each in an idle, so a track change's frame isn't the one that pays for it.
        const idle = fn => new Promise(resolve => {
            GLib.idle_add(GLib.PRIORITY_LOW, () => {
                resolve(fn());
                return GLib.SOURCE_REMOVE;
            });
        });
        const px = p => [p.get_pixels(), p.get_width(), p.get_height(), p.get_n_channels(), p.get_rowstride()];
        return {bands: await idle(() => bands(coverHues(...px(square)))), analysis: await idle(() => analyse(...px(small)))};
    }
}
