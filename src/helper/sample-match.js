#!/usr/bin/gjs -m
// Finds the Splice samples a vocal stem uses, for swell-prep. A process of its own, since it holds about 400 MB while it runs.
//   sample-match.js STEM     STEM is raw 32-bit float, 16 kHz, mono. Prints {index, seconds, voiced, hits: [...]}
//
// The index is <data>/sample-index, from the swell-sample-index repo's release. Decoding it and building its hash tables takes
// over a minute on one core, so that happens once and goes in <cache>/sample-index/<version>. No audio is in either.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {NAME} from '../constants.js';
import {decodeBlock} from '../lib/samples/codec.js';
import {lengthsToOffsets, loadMeta} from '../lib/samples/meta.js';
import {buildReport} from '../lib/samples/report.js';
import {queryFeatures, sampleInfo, search, WebIndex} from '../lib/samples/search.js';
import {keptHits} from '../lib/songIndex.js';

const home = GLib.get_user_data_dir(), root = `${home}/${NAME}/sample-index`;
const read = path => GLib.file_get_contents(path)[1];
const log = text => printerr(text);
const text = bytes => new TextDecoder().decode(bytes);

function gunzip(bytes) {
    const converter = new Gio.ZlibDecompressor({format: Gio.ZlibCompressorFormat.GZIP});
    const input = new Gio.ConverterInputStream({base_stream: Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(bytes)), converter});
    const out = Gio.MemoryOutputStream.new_resizable();
    out.splice(input, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET, null);
    return out.steal_as_bytes().toArray();
}

const sha = bytes => GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, new GLib.Bytes(bytes));

// A copied index can be cut short. Checked only on the way to the cache, which is what everything after trusts.
function file(f, verify) {
    const parts = f.chunks.map(c => {
        const bytes = read(`${root}/${c.path}`);
        if (verify && sha(bytes) !== c.sha256)
            throw new Error(`the sample index is damaged: ${c.path}`);
        return bytes;
    });
    const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        whole.set(p, at);
        at += p.length;
    }
    return f.gz ? gunzip(whole) : whole;
}

const TABLES = {codes: Uint8Array, keyStart: Uint32Array, pFile: Uint32Array, pT: Uint16Array, pP8: Uint16Array, idf: Float32Array};

// GLib hands back bytes with no promise of alignment, and a wider typed array needs it.
function typed(bytes, Type) {
    if (bytes.byteOffset % Type.BYTES_PER_ELEMENT === 0)
        return new Type(bytes.buffer, bytes.byteOffset, bytes.length / Type.BYTES_PER_ELEMENT);
    return new Type(bytes.slice().buffer);
}

function openIndex(manifest) {
    const m = manifest.index, cache = `${GLib.get_user_cache_dir()}/${NAME}/sample-index/${manifest.version}`;
    const done = GLib.file_test(`${cache}/ready`, GLib.FileTest.EXISTS);
    const offsets = lengthsToOffsets(file(m.lengths, !done), m.samples), bases = file(m.bases, !done);
    const meta = loadMeta(JSON.parse(text(file(m.meta, !done))), file(m.uuids, !done));
    if (done) {
        const idx = new WebIndex(typed(read(`${cache}/codes`), Uint8Array), offsets, bases, meta);
        const tables = {};
        for (const [name, Type] of Object.entries(TABLES)) {
            if (name !== 'codes')
                tables[name] = typed(read(`${cache}/${name}`), Type);
        }
        return idx.setPostings(tables);
    }
    log('building the sample index, once');
    const codes = new Uint8Array(m.frames);
    for (const b of m.blocks)
        decodeBlock(file(b, true), codes, offsets, bases, b.f0, b.f1);
    const idx = new WebIndex(codes, offsets, bases, meta).build();
    // Another version's tables are no use to anyone, and they're the biggest thing here.
    GLib.spawn_sync(null, ['rm', '-rf', GLib.path_get_dirname(cache)], null, GLib.SpawnFlags.SEARCH_PATH, null);
    GLib.mkdir_with_parents(cache, 0o755);
    const tables = {codes, ...idx.postings()};
    for (const name of Object.keys(TABLES)) {
        const t = tables[name];
        GLib.file_set_contents(`${cache}/${name}`, new Uint8Array(t.buffer, t.byteOffset, t.byteLength));
    }
    GLib.file_set_contents(`${cache}/ready`, '');
    return idx;
}

// Its parent is the worker, and search() never returns to a main loop to hear anything: a stopped worker must not leave this running.
const parent = () => text(read('/proc/self/stat')).replace(/^.*\) /, '').split(' ')[1];
const startedBy = parent();
let tick = 0;
const leaveWithWorker = () => {
    if (++tick % 64 === 0 && parent() !== startedBy)
        imports.system.exit(1);
};

const t0 = GLib.get_monotonic_time();
const manifest = JSON.parse(text(read(`${root}/manifest.json`)));
const idx = openIndex(manifest);
log(`index open after ${Math.round((GLib.get_monotonic_time() - t0) / 1e6)} s`);
const pcm = read(ARGV[0]);
const stem = typed(pcm, Float32Array);
const {qc, gap} = queryFeatures(stem);
let voiced = 0;
for (let i = 0; i < qc.length; i++) {
    if (!Number.isNaN(qc[i]))
        voiced++;
}
let stage = '';
const results = search(idx, qc, gap, {
    onProgress: (name, fraction) => {
        leaveWithWorker();
        if (name !== stage)
            log(name);
        stage = name;
        return fraction;
    },
});
const report = buildReport(results, f => sampleInfo(idx, f));
print(JSON.stringify({
    index: manifest.version,
    seconds: Math.round((GLib.get_monotonic_time() - t0) / 1e6),
    voiced: Math.round(1000 * voiced / Math.max(1, qc.length)) / 1000,
    hits: keptHits(report),
}));
