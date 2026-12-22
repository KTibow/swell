// Sets up what prepared songs need, in a private directory under the data dir: the official uv, pinned and checksummed,
// and through it the tool and yt-dlp. It only starts after the user's OK in Settings. Nothing here uses sudo or a shell.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {NAME, USER_AGENT} from '../constants.js';
import {dataDir, readJson} from './io.js';
import {BACKEND, classifyFailure, errorSummary, ffmpegCommand, installStep, layout, modelsStep, updateStep, UV, uvEnv, uvUrl, ytdlpStep} from '../lib/prepPlan.js';

const HEARTBEAT_MS = 5000;
const BLOCKED_RECHECK_S = 10;
const WHEEL = new RegExp(`^${NAME}_prep-.*-py3-none-any\\.whl$`);

class SetupError extends Error {
    constructor(kind, message) {
        super(message);
        this.kind = kind;
    }
}

const isFile = path => GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE);

export function findTool(name) {
    return GLib.find_program_in_path(name) ?? [`${GLib.get_home_dir()}/.local/bin/${name}`].find(isFile) ?? null;
}

export const runtimeRoot = () => dataDir('runtime');
export const managedBinary = (root = runtimeRoot()) => {
    const path = `${layout(root).bin}/${NAME}-prep`;
    return isFile(path) ? path : null;
};
// One the user put there themselves, from a terminal. It needs no setup at all.
export const externalBinary = () => findTool(`${NAME}-prep`);

export class PrepSetup {
    constructor({root = runtimeRoot(), wheelDir, onChange = () => {}, arch = null, builds = UV.builds, url = uvUrl, find = findTool, heartbeatMs = HEARTBEAT_MS, log = () => {}}) {
        Object.assign(this, {root, wheelDir, onChange, arch, builds, url, find, heartbeatMs, log});
        this.l = layout(root);
        this.status = {state: 'idle'};
        this.running = false;
        this.stopping = null;
    }

    _set(patch) {
        this.status = {...this.status, ...patch};
        this.onChange();
    }

    // The name of the wheel bundled with this copy of the extension, or null.
    async wheel() {
        if (this.wheelName === undefined) {
            const r = await this._capture(['ls', '-1', this.wheelDir]);
            this.wheelName = r.out.split('\n').find(n => WHEEL.test(n)) ?? null;
        }
        return this.wheelName;
    }

    // {name, id, requires}. id changes with the wheel's content, and requires with its dependencies. null if this copy has no wheel.
    async wheelInfo() {
        if (this.info === undefined) {
            const name = await this.wheel();
            const saved = name ? await readJson(`${this.wheelDir}/wheel.json`) : null;
            this.info = name ? {name, id: saved?.sha256 ?? name, requires: saved?.requires ?? null} : null;
        }
        return this.info;
    }

    async isReady() {
        return !!managedBinary(this.root) && this.status.installed === (await this.wheelInfo())?.id && this.status.models === BACKEND.asr;
    }

    start() {
        if (this.running) {
            this.restart = this.stopping === 'cancel';
            return;
        }
        this._clearRecheck();
        this.stopping = null;
        this.running = true;
        this._run().finally(() => {
            this.running = false;
            this._stopHeartbeat();
            if (this.restart && !this.destroyed) {
                this.restart = false;
                this.start();
            }
        });
    }

    // Stops for good until started again. uv keeps what it finished in its cache, so a later start doesn't repeat that.
    cancel() {
        this.restart = false;
        this._clearRecheck();
        if (this.running) {
            this._stop('cancel');
        } else if (this.status.state === 'blocked') {
            this._set({state: 'cancelled'});
        }
    }

    // Disable and lock end up here. The state stays 'working', which is how the next enable knows to carry on.
    destroy() {
        this.destroyed = true;
        this._clearRecheck();
        if (this.running)
            this._stop('destroy');
        if (this.status.state === 'working')
            this.status = {...this.status, interrupted: true};
        this.session?.abort();
    }

    _stop(why) {
        this.stopping = why;
        this.cancellable?.cancel();
        this.proc?.send_signal(15);
    }

    _clearRecheck() {
        if (this.recheck)
            GLib.source_remove(this.recheck);
        this.recheck = 0;
    }

    _startHeartbeat() {
        this.heartbeat = GLib.timeout_add(GLib.PRIORITY_LOW, this.heartbeatMs, () => {
            this._measure();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopHeartbeat() {
        if (this.heartbeat)
            GLib.source_remove(this.heartbeat);
        this.heartbeat = 0;
    }

    async _measure() {
        if (this.measuring)
            return;
        this.measuring = true;
        const r = await this._capture(['nice', 'du', '-sb', this.root], false).catch(() => null);
        this.measuring = false;
        if (this.running && !this.stopping && this.status.state === 'working')
            this._set({bytes: parseInt(r?.out) || this.status.bytes});
    }

    async _run() {
        this.cancellable = new Gio.Cancellable();
        try {
            this._set({state: 'working', phase: 'check', error: null, kind: null, command: null, interrupted: false, bytes: 0});
            this._startHeartbeat();
            if (!this.find('ffmpeg')) {
                this._set({state: 'blocked', command: ffmpegCommand(n => !!GLib.find_program_in_path(n))});
                this.recheck = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, BLOCKED_RECHECK_S, () => {
                    if (this.find('ffmpeg')) {
                        this.recheck = 0;
                        this.start();
                        return GLib.SOURCE_REMOVE;
                    }
                    return GLib.SOURCE_CONTINUE;
                });
                return;
            }
            const wheel = await this.wheel();
            if (!wheel)
                throw new SetupError('nowheel', '');
            await this._check(['mkdir', '-p', this.root]);
            await this._ensureUv();
            const wheelPath = `${this.wheelDir}/${wheel}`;
            const info = await this.wheelInfo();
            if (await this._update(wheelPath, info))
                return;
            this._set({phase: 'prep'});
            await this._step(installStep(this.l, wheelPath).argv);
            await this._models();
            this.log('[setup] word timing works');
            await this._check(['rm', '-rf', this.l.cache]);
            this._set({phase: 'ytdlp'});
            const yt = ytdlpStep(this.l);
            await this._step(yt.argv, yt.env);
            this._set({state: 'ready', phase: null, installed: info.id, requires: info.requires, models: BACKEND.asr});
        } catch (e) {
            if (this.stopping === 'destroy')
                return;
            if (this.stopping === 'cancel')
                this._set({state: 'cancelled', phase: null});
            else
                this._set({state: 'failed', phase: null, kind: e.kind ?? classifyFailure(e.message), error: e.message});
        }
    }

    // A new wheel with the same dependencies: just our package, then the same check. True if that did it. Only a check that fails goes on
    // to a full install: a network problem isn't the install's fault, and shouldn't cost a gigabyte to find out.
    async _update(wheelPath, info) {
        const {installed, requires, models} = this.status;
        const sameDeps = info.requires && requires === info.requires;
        if (!installed || models !== BACKEND.asr || !sameDeps || !managedBinary(this.root))
            return false;
        try {
            this._set({phase: 'update'});
            await this._step(updateStep(this.l, wheelPath).argv);
            await this._models('update');
        } catch (e) {
            const kind = e.kind ?? classifyFailure(e.message);
            if (this.stopping || kind === 'network' || kind === 'disk')
                throw e;
            this.log(`[setup] the update failed its check, installing in full: ${e.message}`);
            return false;
        }
        this.log('[setup] updated our own package, nothing downloaded');
        this._set({state: 'ready', phase: null, installed: info.id, requires: info.requires, models: BACKEND.asr});
        return true;
    }

    async _models(phase = 'models') {
        if (!managedBinary(this.root))
            throw new SetupError('other', `The install finished, but ${this.l.bin} has no ${NAME}-prep.`);
        this._set({phase});
        const step = modelsStep(this.l);
        await this._step(step.argv, step.env);
    }

    async _arch() {
        return this.arch ?? (await this._capture(['uname', '-m'])).out.trim();
    }

    async _ensureUv() {
        if (isFile(this.l.uv))
            return;
        this._set({phase: 'uv'});
        const arch = await this._arch();
        const build = this.builds[arch];
        if (!build)
            throw new SetupError('platform', `No installer for this processor (${arch}).`);
        const part = `${this.root}/uv-${UV.version}.tar.gz.part`, tmp = `${this.l.uvDir}.tmp`;
        await this._check(['mkdir', '-p', `${this.root}/uv`]);
        await this._download(this.url(build.target), part);
        const sum = (await this._capture(['sha256sum', part])).out.split(/\s/)[0];
        if (sum !== build.sha256) {
            await this._capture(['rm', '-f', part]);
            throw new SetupError('checksum', `Expected ${build.sha256}, got ${sum}.`);
        }
        await this._check(['rm', '-rf', tmp, this.l.uvDir]);
        await this._check(['mkdir', '-p', tmp]);
        await this._check(['tar', '-xzf', part, '-C', tmp, '--strip-components=1']);
        await this._check(['mv', tmp, this.l.uvDir]);
        await this._check(['rm', '-f', part]);
        if (!isFile(this.l.uv))
            throw new SetupError('other', 'The installer archive had no uv in it.');
    }

    async _download(url, path) {
        this.session ??= new Soup.Session({user_agent: USER_AGENT, timeout: 60});
        const msg = Soup.Message.new('GET', url);
        try {
            const input = await new Promise((resolve, reject) => {
                this.session.send_async(msg, GLib.PRIORITY_LOW, this.cancellable, (s, res) => {
                    try {
                        resolve(s.send_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (msg.get_status() !== Soup.Status.OK)
                throw new Error(`HTTP ${msg.get_status()}`);
            const output = await new Promise((resolve, reject) => {
                Gio.File.new_for_path(path).replace_async(null, false, Gio.FileCreateFlags.NONE, GLib.PRIORITY_LOW, this.cancellable, (f, res) => {
                    try {
                        resolve(f.replace_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            await new Promise((resolve, reject) => {
                output.splice_async(input, Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET,
                    GLib.PRIORITY_LOW, this.cancellable, (o, res) => {
                        try {
                            o.splice_finish(res);
                            resolve();
                        } catch (e) {
                            reject(e);
                        }
                    });
            });
        } catch (e) {
            if (this.stopping)
                throw e;
            throw new SetupError('network', `Couldn't download ${url}: ${e.message}`);
        }
    }

    // A tool of ours whose output only matters when it fails.
    async _check(argv) {
        if (this.stopping)
            throw new Error('stopped');
        const r = await this._capture(argv);
        if (!r.ok)
            throw new Error(`${argv[0]}: ${r.out}`.trim());
    }

    _capture(argv, track = true) {
        return new Promise((resolve, reject) => {
            try {
                const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
                if (track)
                    this.proc = p;
                p.communicate_utf8_async(null, null, (o, res) => {
                    try {
                        const [, out] = o.communicate_utf8_finish(res);
                        resolve({ok: o.get_successful(), out: out ?? ''});
                    } catch (e) {
                        reject(e);
                    }
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    // Runs uv and reads its output as it comes. Lines only matter when it fails: without a terminal uv prints no live
    // progress of its own, which is why the row reports bytes on disk instead.
    async _step(argv, env = {}) {
        if (this.stopping)
            throw new Error('stopped');
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE});
        for (const [k, v] of Object.entries({...uvEnv(this.l), ...env}))
            launcher.setenv(k, v, true);
        launcher.set_cwd(this.root);
        const p = launcher.spawnv(argv);
        this.proc = p;
        const lines = [];
        const stream = new Gio.DataInputStream({base_stream: p.get_stdout_pipe(), newline_type: Gio.DataStreamNewlineType.ANY});
        await new Promise(resolve => {
            const next = () => stream.read_line_async(GLib.PRIORITY_LOW, null, (s, res) => {
                try {
                    const [line] = s.read_line_finish_utf8(res);
                    if (line === null) {
                        resolve();
                        return;
                    }
                    lines.push(line);
                    if (lines.length > 400)
                        lines.splice(40, lines.length - 200);
                    next();
                } catch (e) {
                    resolve();
                }
            });
            next();
        });
        await new Promise(resolve => p.wait_async(null, (o, res) => {
            try {
                o.wait_finish(res);
            } catch (e) {
                // get_successful below says enough
            }
            resolve();
        }));
        this.proc = null;
        if (this.stopping)
            throw new Error('stopped');
        if (!p.get_successful()) {
            const text = errorSummary(lines) || `uv exited with status ${p.get_exit_status()}`;
            throw new SetupError(classifyFailure(lines.join('\n')), text);
        }
    }
}
