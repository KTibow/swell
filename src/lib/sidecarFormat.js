// Sidecar schema helpers shared by the extension and the prep tool. Pure JS. docs/SIDECAR.md is the reference.
import {parseLyricsfile} from './lyricsModel.js';

export const SIDECAR_VERSION = 1;

// The prepared audio's own length, or the listing's in a file that doesn't say.
export const sidecarLength = doc => doc?.match?.audio_s ?? doc?.match?.duration_s;

// Uploads of one recording can be seconds apart with their timing shifted by as much, and only a video ID proves it's the same upload:
// with anything else, a length over a second off is taken for another cut. SAME_UPLOAD_TOLERANCE_S only guards against a stale address.
export const SAME_UPLOAD_TOLERANCE_S = 3;
export const SAME_CUT_TOLERANCE_S = 1;

// How far lrclib's times can be from the audio's before a song counts as shifted. Prep measures it.
const SAME_START_S = 0.2;

// Whether a song's file can be played along with a track this long. Its audio is that long, or the listing it was made for is and only the end of the upload
// differs, which its words landing on lrclib's times shows.
export function fitsTrack(doc, lengthSec) {
    if (validateSidecar(doc, lengthSec, SAME_CUT_TOLERANCE_S))
        return true;
    const shift = doc?.made_by?.offset, listed = doc?.match?.duration_s;
    return validateSidecar(doc, lengthSec, SAME_UPLOAD_TOLERANCE_S) && !!shift && Math.abs(shift) <= SAME_START_S && Math.abs(listed - lengthSec) <= SAME_CUT_TOLERANCE_S;
}

export function validateSidecar(doc, lengthSec, tolerance = SAME_CUT_TOLERANCE_S) {
    if (!doc || doc.version !== SIDECAR_VERSION)
        return false;
    // The file is keyed on artist + title only, so a different cut of the song must not use it.
    const d = sidecarLength(doc);
    if (lengthSec > 0 && Number.isFinite(d) && Math.abs(d - lengthSec) > tolerance)
        return false;
    return true;
}

// `lines` in Lyricsfile shape, as JSON. Re-enters the Lyricsfile path so behaviour can't diverge.
export function buildSidecarLines(lines, durationMs) {
    const yaml = ['version: "1.0"', 'metadata:', '  title: x', '  artist: x', 'lines:'];
    for (const l of lines) {
        yaml.push(`  - text: ${JSON.stringify(String(l.text ?? ''))}`, `    start_ms: ${Math.round(l.start_ms)}`);
        if (Number.isFinite(l.end_ms))
            yaml.push(`    end_ms: ${Math.round(l.end_ms)}`);
        if (Array.isArray(l.words) && l.words.length) {
            yaml.push('    words:');
            for (const w of l.words) {
                yaml.push(`      - text: ${JSON.stringify(String(w.text ?? ''))}`, `        start_ms: ${Math.round(w.start_ms)}`);
                if (Number.isFinite(w.end_ms))
                    yaml.push(`        end_ms: ${Math.round(w.end_ms)}`);
            }
        }
    }
    return parseLyricsfile(yaml.join('\n'), durationMs)?.lines ?? null;
}
