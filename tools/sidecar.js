#!/usr/bin/gjs -m
// Makes a per-track sidecar with lyrics in it. The background is prep's to make: swell-prep file. See docs/SIDECAR.md.
//   gjs -m tools/sidecar.js key    --artist A --title T                 prints the path it belongs at
//   gjs -m tools/sidecar.js make   --artist A --title T --duration 227 [--lyricsfile song.yaml | --lrc song.lrc] [-o out.json]
import GLib from 'gi://GLib';
import {NAME} from '../src/constants.js';
import {trackIdentity} from '../src/lib/matching.js';
import {SIDECAR_VERSION} from '../src/lib/sidecarFormat.js';

const [cmd, ...rest] = ARGV;
const o = {};
for (let i = 0; i < rest.length; i += 2)
    o[rest[i].replace(/^-+/, '')] = rest[i + 1];
const need = k => {
    if (!o[k]) {
        printerr(`missing --${k}`);
        imports.system.exit(2);
    }
    return o[k];
};
const dec = new TextDecoder();
const readText = p => dec.decode(GLib.file_get_contents(p)[1]);
const pathFor = (artist, title) => {
    const h = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, trackIdentity(artist, title), -1).slice(0, 32);
    return GLib.build_filenamev([GLib.get_user_data_dir(), NAME, 'tracks', `${h}.json`]);
};

if (cmd === 'key') {
    print(pathFor(need('artist'), need('title')));
} else if (cmd === 'make') {
    const doc = {
        version: SIDECAR_VERSION,
        match: {artist: need('artist'), title: need('title'), duration_s: parseFloat(need('duration'))},
    };
    if (o.lyricsfile)
        doc.lyrics = {lyricsfile: readText(o.lyricsfile)};
    else if (o.lrc)
        doc.lyrics = {lrc: readText(o.lrc)};
    const out = o.o ?? pathFor(doc.match.artist, doc.match.title);
    GLib.mkdir_with_parents(GLib.path_get_dirname(out), 0o755);
    GLib.file_set_contents(out, JSON.stringify(doc));
    print(out);
} else {
    printerr('usage: sidecar.js key|make ...');
    imports.system.exit(2);
}
