// The one artist list. Pure JS, no GI.
import {normalize} from './matching.js';

export const parseArtists = text => mergeArtists(text.split(','));

export function mergeArtists(...lists) {
    const seen = new Set(), out = [];
    for (const raw of lists.flat()) {
        const name = raw.trim(), key = normalize(name);
        if (key && !seen.has(key)) {
            seen.add(key);
            out.push(name);
        }
    }
    return out;
}

const TOP_ARTISTS = 10;

// Whose songs get prepared: the list in Settings, and with counting on, the ten most played.
export function preparedArtists(settings, plays) {
    if (!settings.get_boolean('prepare-artists-on'))
        return [];
    const top = settings.get_boolean('count-plays') ? Object.entries(plays ?? {}).sort((a, b) => b[1] - a[1]).slice(0, TOP_ARTISTS).map(e => e[0]) : [];
    return mergeArtists(settings.get_strv('artists'), top);
}

// What the entry row does. Text commits after a short pause, on Enter, and when something needs the list right now, so
// a name doesn't wait on a key press nobody knew to make. Only clearing it takes that key press. A commit that changes the list starts a search; one that changes
// nothing asks nothing. schedule(fn, ms) returns a function that cancels it.
export class ArtistEditor {
    constructor({settings, schedule, delayMs = 1500, preparing}) {
        Object.assign(this, {settings, schedule, delayMs, preparing});
        this.cancel = null;
        this.text = null;
    }

    // An empty row only clears the list when someone presses apply. A row being destroyed reads as empty too, so the pause and closing the
    // window must never take it as a request to forget everything.
    typed(text) {
        this.cancel?.();
        this.cancel = null;
        if (!parseArtists(text).length) {
            this.text = null;
            return;
        }
        this.text = text;
        this.cancel = this.schedule(() => {
            this.cancel = null;
            this.commit();
        }, this.delayMs);
    }

    // Apply, pressed on purpose: the one way to empty the list.
    apply(text) {
        this.cancel?.();
        this.cancel = null;
        this.text = text;
        return this.commit();
    }

    // Returns the list as committed.
    commit() {
        this.cancel?.();
        this.cancel = null;
        if (this.text === null)
            return this.settings.get_strv('artists');
        const names = parseArtists(this.text);
        this.text = null;
        const before = this.settings.get_strv('artists');
        if (names.length === before.length && names.every((n, i) => n === before[i]))
            return names;
        this.settings.set_strv('artists', names);
        this.settings.set_uint('prefetch-request', this.settings.get_uint('prefetch-request') + 1);
        if (this.preparing())
            this.settings.set_uint('prepare-request', this.settings.get_uint('prepare-request') + 1);
        return names;
    }
}
