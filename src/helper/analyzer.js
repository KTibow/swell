#!/usr/bin/gjs -m
// Audio helper. Runs in its own process so analysis never touches the shell's main thread.
//
// Reads the default sink's monitor through pw-record (or parec) and writes what lib/hearing.js hears in it to stdout, as it hears it:
//     h <kind> <v> <c>       a hit: kick, clap or other, how hard, how bright
//     v <size> <on> <sub>    how it sounds, 34 times a second
//     s <status>             capturing | idle | signal | silent | no-data | data | capture-exited <when> | capture-failed <reason>
//
// stdin commands: run, pause, quit. EOF on stdin (the shell went away) means quit.
// Audio is only ever held in a 23 ms analysis window. It is never stored or sent anywhere.
//
// `--offline FILE.s16` prints the same lines for raw 22.05 kHz mono PCM, each with its time in front.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLibUnix from 'gi://GLibUnix';
import {Ear, RATE} from '../lib/hearing.js';

const makeEar = say => new Ear({
    onHit: ({kind, v, c}) => say(`h ${kind} ${v.toFixed(3)} ${c.toFixed(3)}`),
    onSound: ({size, on, sub}) => say(`v ${size.toFixed(3)} ${on.toFixed(3)} ${sub.toFixed(3)}`),
});

function runOffline(path) {
    const [, bytes] = GLib.file_get_contents(path);
    const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1), chunk = 64;
    let at = 0;
    const ear = makeEar(line => print(((at + chunk) / RATE).toFixed(3), line));
    for (; at < samples.length; at += chunk)
        ear.push(samples.subarray(at, at + chunk));
}

// ----- live --------------------------------------------------------------------------------------------------------
const LATENCY_MS = 20;       // PipeWire hands audio out about every 21 ms anyway

class Live {
    constructor() {
        this.loop = new GLib.MainLoop(null, false);
        this.stdout = new GioUnix.OutputStream({fd: 1, close_fd: false});
        this.stdin = new Gio.DataInputStream({base_stream: new GioUnix.InputStream({fd: 0, close_fd: false})});
        this.proc = null;
        this.cancel = null;
        this.wantRun = false;
        this.backend = 0;
        this.startedAt = 0;
        this.fails = 0;
        this.leftover = null;
        this.encoder = new TextEncoder();
        this.silent = null;
        this.ear = makeEar(line => {
            this.send(line);
            if (line[0] === 'v')
                this.report();
        });
    }

    start() {
        GLibUnix.signal_add_full(GLib.PRIORITY_DEFAULT, 15 /* SIGTERM */, () => {
            this.quit();
            return GLib.SOURCE_REMOVE;
        });
        this.readCommand();
        this.loop.run();
        this.stopCapture();
    }

    // A blocking write: if the shell stops reading there's no point analyzing anyway, and if it's gone this throws.
    send(line) {
        try {
            this.stdout.write_bytes(new GLib.Bytes(this.encoder.encode(`${line}\n`)), null);
        } catch (e) {
            this.quit();
        }
    }

    readCommand() {
        this.stdin.read_line_async(GLib.PRIORITY_DEFAULT, null, (o, res) => {
            let line = null;
            try {
                [line] = o.read_line_finish_utf8(res);
            } catch (e) {
                line = null;
            }
            if (line === null) {
                this.quit();
                return;
            }
            this.command(line.trim());
            this.readCommand();
        });
    }

    command(verb) {
        if (verb === 'run') {
            this.wantRun = true;
            this.startCapture();
        } else if (verb === 'pause') {
            this.wantRun = false;
            this.stopCapture();
            this.send('s idle');
        } else if (verb === 'quit') {
            this.quit();
        }
    }

    quit() {
        this.stopCapture();
        if (this.loop.is_running())
            this.loop.quit();
    }

    argv() {
        const backends = [];
        if (GLib.find_program_in_path('pw-record')) {
            // stream.capture.sink reads the sink's output, not a microphone. media.* are what mixers show the user.
            backends.push(['pw-record', '--raw', '--rate', String(RATE), '--channels', '1', '--format', 's16', '--latency', `${LATENCY_MS}ms`,
                '-P', `{ stream.capture.sink=true node.name=${this.nodeName} media.name="Music visualizer (speaker output only)" ` +
                `application.name=${this.nodeName} application.id=${this.nodeName} }`, '-']);
        }
        if (GLib.find_program_in_path('parec')) {
            backends.push(['parec', '--device=@DEFAULT_MONITOR@', '--format=s16le', `--rate=${RATE}`, '--channels=1',
                `--latency-msec=${LATENCY_MS}`, '--raw', `--client-name=${this.nodeName}`]);
        }
        return backends;
    }

    startCapture() {
        if (this.proc)
            return;
        this.nodeName = GLib.getenv('SWELL_NODE_NAME') || 'swell-analyzer';
        const backends = this.argv();
        if (!backends.length) {
            this.send('s capture-failed no pw-record or parec');
            return;
        }
        const argv = backends[this.backend % backends.length];
        let proc;
        try {
            proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this.captureDied();
            return;
        }
        this.proc = proc;
        this.cancel = new Gio.Cancellable();
        this.startedAt = GLib.get_monotonic_time();
        this.gotData = false;
        const pipe = proc.get_stdout_pipe();
        this.lastData = this.startedAt;
        this.noData = false;
        this.dog = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            const stale = GLib.get_monotonic_time() - this.lastData > 4_000_000;
            if (stale !== this.noData) {
                this.noData = stale;
                this.send(stale ? 's no-data' : 's data');
            }
            return GLib.SOURCE_CONTINUE;
        });
        this.watch = pipe.create_source(null);
        this.watch.set_callback(() => this.onReadable(pipe));
        this.watch.attach(null);
        proc.wait_async(this.cancel, (p, res) => {
            try {
                p.wait_finish(res);
            } catch (e) {
                return;   // cancelled by stopCapture
            }
            if (this.proc === p) {
                this.proc = null;
                this.captureDied();
            }
        });
        this.send('s capturing');
    }

    captureDied() {
        this.fails++;
        const quick = GLib.get_monotonic_time() - this.startedAt < 3_000_000 || !this.gotData;
        if (quick)
            this.backend++;
        this.send(`s capture-exited ${quick ? 'quickly' : 'after running'}`);
        if (!this.wantRun)
            return;
        if (this.fails >= 6) {
            this.send('s capture-failed capture keeps exiting');
            this.wantRun = false;
            return;
        }
        const delay = Math.min(30, 2 ** this.fails) * 1000;
        this.retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this.retryId = 0;
            if (this.wantRun)
                this.startCapture();
            return GLib.SOURCE_REMOVE;
        });
    }

    stopCapture() {
        if (this.retryId) {
            GLib.source_remove(this.retryId);
            this.retryId = 0;
        }
        if (this.cancel) {
            this.cancel.cancel();
            this.cancel = null;
        }
        this.watch?.destroy();
        this.watch = null;
        if (this.dog)
            GLib.source_remove(this.dog);
        this.dog = 0;
        if (this.proc) {
            this.proc.send_signal(15);
            this.proc = null;
        }
        this.leftover = null;
    }

    // Called only when the pipe has data, so this read doesn't block.
    onReadable(pipe) {
        let data;
        try {
            data = pipe.read_bytes(8192, null).toArray();
        } catch (e) {
            data = null;
        }
        if (!data || data.length === 0) {
            this.watch = null;
            return GLib.SOURCE_REMOVE;   // EOF: wait_async sees the exit
        }
        this.gotData = true;
        this.lastData = GLib.get_monotonic_time();
        this.fails = 0;
        this.consume(data);
        return GLib.SOURCE_CONTINUE;
    }

    // Tells the shell what's actually arriving, rarely. Capturing silence looks exactly like success otherwise.
    report() {
        const silent = this.ear.silentFor > 4;
        if (silent !== this.silent) {
            this.silent = silent;
            this.send(silent ? 's silent' : 's signal');
        }
    }

    consume(data) {
        // s16 samples can straddle reads
        let buf = data;
        if (this.leftover !== null) {
            buf = new Uint8Array(data.length + 1);
            buf[0] = this.leftover;
            buf.set(data, 1);
            this.leftover = null;
        }
        const n = buf.length >> 1;
        if (buf.length & 1)
            this.leftover = buf[buf.length - 1];
        // Int16Array needs even alignment, and toArray() gives no such promise.
        if (buf.byteOffset & 1)
            buf = buf.slice();
        this.ear.push(new Int16Array(buf.buffer, buf.byteOffset, n));
    }
}

const off = ARGV.indexOf('--offline');
if (off >= 0)
    runOffline(ARGV[off + 1]);
else
    new Live().start();
