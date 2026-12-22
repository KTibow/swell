// The extension's end of the analyzer process. All it does is parse lines; no audio ever enters the shell.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {NAME} from '../constants.js';

const IDLE_EXIT_MS = 30_000;

export class AudioLink {
    // onHit and onSound as lib/hearing.js has them, onStatus(status, detail) with the helper's statuses, plus helper-exited and failed
    constructor(helperPath, {onHit, onSound, onStatus}) {
        this.helperPath = helperPath;
        this.onHit = onHit;
        this.onSound = onSound;
        this.onStatus = onStatus;
        this.proc = null;
        this.stdin = null;
        this.wantRun = false;
        this.failures = 0;
        this.respawnTimer = 0;
        this.idleTimer = 0;
    }

    destroy() {
        this.wantRun = false;
        this._clearTimers();
        this._kill();
    }

    _clearTimers() {
        if (this.respawnTimer)
            GLib.source_remove(this.respawnTimer);
        if (this.idleTimer)
            GLib.source_remove(this.idleTimer);
        this.respawnTimer = 0;
        this.idleTimer = 0;
    }

    _kill() {
        this.cancellable?.cancel();
        this.cancellable = null;
        if (this.proc) {
            // Closing stdin or SIGTERM both make the helper stop capture and exit; it never outlives us.
            this.proc.send_signal(15);
            this.proc = null;
        }
        this.stdin = null;
    }

    run() {
        this.wantRun = true;
        if (this.idleTimer) {
            GLib.source_remove(this.idleTimer);
            this.idleTimer = 0;
        }
        if (this.proc) {
            this._send('run');
            return;
        }
        if (!this.respawnTimer)
            this._spawn();
    }

    // Capture stops at once. The process lingers briefly so a quick resume is instant, then exits; zero CPU either way.
    pause() {
        this.wantRun = false;
        if (this.respawnTimer) {
            GLib.source_remove(this.respawnTimer);
            this.respawnTimer = 0;
        }
        if (!this.proc)
            return;
        this._send('pause');
        if (!this.idleTimer) {
            this.idleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, IDLE_EXIT_MS, () => {
                this.idleTimer = 0;
                this._kill();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _send(line) {
        if (!this.stdin)
            return;
        this.stdin.write_bytes_async(new GLib.Bytes(new TextEncoder().encode(`${line}\n`)), GLib.PRIORITY_DEFAULT, null, (o, res) => {
            try {
                o.write_bytes_finish(res);
            } catch (e) {
                // The helper is gone. wait_async below handles it.
            }
        });
    }

    _spawn() {
        this.spawnCount = (this.spawnCount ?? 0) + 1;
        const gjs = GLib.find_program_in_path('gjs') ?? GLib.find_program_in_path('gjs-console');
        if (!gjs) {
            this.onStatus('failed', 'gjs not found');
            return;
        }
        let proc;
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
            });
            launcher.setenv('SWELL_NODE_NAME', `${NAME}-analyzer`, true);
            proc = launcher.spawnv([gjs, '-m', this.helperPath]);
        } catch (e) {
            this._onExit();
            return;
        }
        this.proc = proc;
        this.stdin = proc.get_stdin_pipe();
        this.cancellable = new Gio.Cancellable();
        const out = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
        this._read(out, this.cancellable);
        proc.wait_async(this.cancellable, (p, res) => {
            try {
                p.wait_finish(res);
            } catch (e) {
                return;     // we killed it on purpose
            }
            if (this.proc === p) {
                this.proc = null;
                this.stdin = null;
                this._onExit();
            }
        });
        this._send('run');
    }

    _onExit() {
        if (!this.wantRun)
            return;
        this.failures++;
        this.onStatus('helper-exited');
        if (this.failures > 6) {
            this.onStatus('failed', 'the helper keeps exiting');
            return;
        }
        this.respawnTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.min(60, 2 ** this.failures) * 1000, () => {
            this.respawnTimer = 0;
            if (this.wantRun)
                this._spawn();
            return GLib.SOURCE_REMOVE;
        });
    }

    _read(stream, cancellable) {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            let line;
            try {
                [line] = s.read_line_finish_utf8(res);
            } catch (e) {
                return;
            }
            if (line === null)
                return;
            this._onLine(line);
            this._read(stream, cancellable);
        });
    }

    _onLine(line) {
        if (line.startsWith('v ')) {
            this.failures = 0;
            const [size, on, sub] = line.slice(2).split(' ').map(Number);
            this.onSound({size, on, sub});
        } else if (line.startsWith('h ')) {
            const [, kind, v, c] = line.split(' ');
            this.onHit({kind, v: Number(v), c: Number(c)});
        } else if (line.startsWith('s capture-failed')) {
            this.onStatus('failed', line.slice('s capture-failed '.length));
        } else if (line.startsWith('s ')) {
            // "capture-exited quickly": the first word is the status, the rest is detail.
            const [status, ...detail] = line.slice(2).split(' ');
            this.onStatus(status, detail.join(' '));
        }
    }
}
