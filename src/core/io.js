// Async-only file helpers. Nothing in the extension does synchronous file I/O: see readOutright for the one helper that does.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {NAME} from '../constants.js';

export const cacheDir = (...parts) => GLib.build_filenamev([GLib.get_user_cache_dir(), NAME, ...parts]);
export const dataDir = (...parts) => GLib.build_filenamev([GLib.get_user_data_dir(), NAME, ...parts]);
export const sha256 = s => GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, s, -1);

// Waiting for each of thousands of small files in turn takes ten times as long as reading them. A process with nothing on screen and one list to print can
// read them outright. Never in the shell, or its settings.
let outright = false;
export const readOutright = () => {
    outright = true;
};

export function loadBytes(path, cancellable = null) {
    return new Promise((resolve, reject) => {
        if (outright) {
            resolve(Gio.File.new_for_path(path).load_contents(cancellable)[1]);
            return;
        }
        Gio.File.new_for_path(path).load_contents_async(cancellable, (f, res) => {
            try {
                const [, contents] = f.load_contents_finish(res);
                resolve(contents);
            } catch (e) {
                reject(e);
            }
        });
    });
}

// zlib data -> the bytes it holds, unzipped on a worker thread.
export function inflate(bytes, cancellable = null) {
    const input = new Gio.ConverterInputStream({
        base_stream: Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(bytes)),
        converter: new Gio.ZlibDecompressor({format: Gio.ZlibCompressorFormat.ZLIB}),
    });
    const out = Gio.MemoryOutputStream.new_resizable();
    return new Promise((resolve, reject) => {
        out.splice_async(input, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET, GLib.PRIORITY_DEFAULT, cancellable, (o, res) => {
            try {
                o.splice_finish(res);
                resolve(out.steal_as_bytes().toArray());
            } catch (e) {
                reject(e);
            }
        });
    });
}

// Missing, unreadable or corrupt files all read as null: a cache is allowed to lose things.
export async function readJson(path, cancellable = null) {
    try {
        return JSON.parse(new TextDecoder().decode(await loadBytes(path, cancellable)));
    } catch (e) {
        // Out of files says nothing about this one, and a list made without it would be wrong.
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) || (outright && e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TOO_MANY_OPEN_FILES)))
            throw e;
        return null;
    }
}

const knownDirs = new Set();

export async function ensureDir(path, cancellable = null) {
    if (knownDirs.has(path))
        return;
    const parent = GLib.path_get_dirname(path);
    if (parent !== path && parent !== '/')
        await ensureDir(parent, cancellable);
    await new Promise((resolve, reject) => {
        Gio.File.new_for_path(path).make_directory_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            try {
                f.make_directory_finish(res);
                resolve();
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                    resolve();
                else
                    reject(e);
            }
        });
    });
    knownDirs.add(path);
}

export async function writeBytes(path, bytes, cancellable = null) {
    await ensureDir(GLib.path_get_dirname(path), cancellable);
    await new Promise((resolve, reject) => {
        Gio.File.new_for_path(path).replace_contents_bytes_async(new GLib.Bytes(bytes), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export const writeJson = (path, value, cancellable = null) =>
    writeBytes(path, new TextEncoder().encode(JSON.stringify(value)), cancellable);

// The names in a directory, [] if it isn't there.
export function listNames(path, cancellable = null) {
    return new Promise((resolve, reject) => {
        if (outright) {
            const names = [];
            try {
                const dir = GLib.Dir.open(path, 0);
                for (let name; (name = dir.read_name());)
                    names.push(name);
                // Left to the garbage collector, a big library runs into the limit on open files.
                dir.close();
            } catch (e) {
                if (e.matches?.(GLib.FileError, GLib.FileError.MFILE)) {
                    reject(e);
                    return;
                }
                // it isn't there
            }
            resolve(names);
            return;
        }
        Gio.File.new_for_path(path).enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            let en;
            try {
                en = f.enumerate_children_finish(res);
            } catch (e) {
                if (isCancelled(e))
                    reject(e);
                else
                    resolve([]);
                return;
            }
            const names = [];
            const more = () => en.next_files_async(64, GLib.PRIORITY_DEFAULT, cancellable, (o, r) => {
                try {
                    const infos = o.next_files_finish(r);
                    if (!infos.length) {
                        en.close(null);
                        resolve(names);
                        return;
                    }
                    names.push(...infos.map(i => i.get_name()));
                    more();
                } catch (e) {
                    reject(e);
                }
            });
            more();
        });
    });
}

// When a file or directory last changed, in microseconds, or 0 if it isn't there. A directory changes when a file in it is added, removed or replaced.
export const modified = path => new Promise(resolve => {
    Gio.File.new_for_path(path).query_info_async('time::modified,time::modified-usec', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, null, (f, res) => {
        try {
            const info = f.query_info_finish(res);
            resolve(info.get_attribute_uint64('time::modified') * 1e6 + info.get_attribute_uint32('time::modified-usec'));
        } catch (e) {
            resolve(0);
        }
    });
});

// Where each stage of a prepared song goes, in stages/. A stage whose results change shape, or get a lot better, gets a new name, here and in paths.py. Then no song has it, your artists'
// songs get it done, and the old folder is deleted.
export const STAGE_FOLDERS = {words: 'words-4', analysis: 'analysis-3', beats: 'beats', samples: 'samples'};

// What the list of songs to prepare and the Songs page are worked out from, which is everything that can change them. Cheap to ask: each is one stat.
// Saving lyrics always writes to blobs/, and a miss for a song nothing was known about makes a folder in idx/.
export const prepSources = () => Promise.all([dataDir('tracks'), ...Object.values(STAGE_FOLDERS).map(f => dataDir('stages', f)),
    dataDir('requests.json'), dataDir('failed.json'), dataDir('plays.json'), dataDir('played-songs.json'),
    cacheDir('albums'), cacheDir('artists'), cacheDir('blobs'), cacheDir('idx'), cacheDir('uploads.json'), cacheDir('lrclibup-asks.json')].map(modified));

// A number from 0 to 1 that's always the same for this name, so a schedule can differ per artist without being remembered anywhere.
export const nameFraction = name => parseInt(sha256(name).slice(0, 8), 16) / 2 ** 32;

// Runs a helper at low priority and resolves with what it printed. Its stdin stays open meanwhile: lyrics-tool.js exits when that closes. onStart gets
// the process, for whoever may want to stop it.
export function helperOutput(extDir, script, args, onStart = () => {}) {
    return new Promise((resolve, reject) => {
        const argv = ['nice', '-n', '19', 'gjs', '-m', `${extDir}/helper/${script}`, '--', ...args];
        const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        onStart(p);
        const out = Gio.MemoryOutputStream.new_resizable();
        out.splice_async(p.get_stdout_pipe(), Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET, GLib.PRIORITY_LOW, null, (o, res) => {
            try {
                o.splice_finish(res);
                const text = new TextDecoder().decode(o.steal_as_bytes().toArray());
                p.wait_async(null, () => resolve(text));
            } catch (e) {
                reject(e);
            }
        });
    });
}

const LOG_CAP = 1024 * 1024;

// Appends to a log file. Past the cap, the old part goes to <path>.1, so it stops at twice the cap.
export async function appendLog(path, text) {
    await ensureDir(GLib.path_get_dirname(path));
    const file = Gio.File.new_for_path(path);
    const size = await new Promise(resolve => file.query_info_async('standard::size', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, null, (f, res) => {
        try {
            resolve(f.query_info_finish(res).get_size());
        } catch (e) {
            resolve(0);
        }
    }));
    if (size > LOG_CAP)
        await new Promise(resolve => file.move_async(Gio.File.new_for_path(`${path}.1`), Gio.FileCopyFlags.OVERWRITE, GLib.PRIORITY_LOW, null, null, (f, res) => {
            try {
                f.move_finish(res);
            } catch (e) {
                // keep appending to the big one
            }
            resolve();
        }));
    await new Promise((resolve, reject) => file.append_to_async(Gio.FileCreateFlags.NONE, GLib.PRIORITY_LOW, null, (f, res) => {
        try {
            const out = f.append_to_finish(res);
            out.write_bytes_async(new GLib.Bytes(new TextEncoder().encode(text)), GLib.PRIORITY_LOW, null, (o, r) => {
                try {
                    o.write_bytes_finish(r);
                    o.close(null);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    }));
}

export function isCancelled(e) {
    return e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ?? false;
}

// A wait that a cancellable can interrupt, and that always removes its own source.
export function sleep(ms, cancellable = null) {
    return new Promise((resolve, reject) => {
        let handler = 0;
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            if (handler)
                cancellable.disconnect(handler);
            resolve();
            return GLib.SOURCE_REMOVE;
        });
        if (cancellable) {
            // Gio.Cancellable.connect runs immediately when already cancelled; never disconnect from inside it.
            handler = cancellable.connect(() => {
                GLib.source_remove(id);
                reject(new Gio.IOErrorEnum({code: Gio.IOErrorEnum.CANCELLED, message: 'cancelled'}));
            });
        }
    });
}
