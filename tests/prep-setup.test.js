// gjs -m tests/prep-setup.test.js — prepared-songs setup and the worker, with a stub uv and a stub tool. Nothing real is installed.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// GLib reads the XDG variables once at startup, so the throwaway dirs need a fresh process.
if (!GLib.getenv('SWELL_TEST_TMP')) {
    const dir = GLib.dir_make_tmp('prep-setup-XXXXXX');
    const l = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    for (const [k, v] of [['SWELL_TEST_TMP', dir], ['HOME', `${dir}/home`], ['XDG_DATA_HOME', `${dir}/data`], ['XDG_CACHE_HOME', `${dir}/cache`], ['PATH', `${dir}/path:/usr/bin:/bin`]])
        l.setenv(k, v, true);
    const child = l.spawnv(['gjs', '-m', GLib.filename_from_uri(import.meta.url)[0]]);
    child.wait(null);
    GLib.spawn_command_line_sync(`rm -rf ${dir}`);
    imports.system.exit(child.get_exit_status());
}
const tmp = GLib.getenv('SWELL_TEST_TMP');

const {PrepSetup, externalBinary, findTool} = await import('../src/core/prepSetup.js');
const {PrepRunner} = await import('../src/core/prepRunner.js');
const plan = await import('../src/lib/prepPlan.js');
const {artistStats, BACKEND, classifyFailure, errorSummary, installStep, layout, prepView, removablePaths, updateStep} = plan;
const {NAME} = await import('../src/constants.js');

let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
    ok ? passed++ : failed++;
};
const write = (path, text, exec = false) => {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, text);
    if (exec)
        GLib.spawn_command_line_sync(`chmod +x ${path}`);
};
const read = path => {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    } catch (e) {
        return '';
    }
};
const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));
async function until(fn, ms = 8000) {
    for (let t = 0; t < ms; t += 20) {
        if (fn())
            return true;
        await wait(20);
    }
    return false;
}

// What uv really prints for the runtime on an ARM system too old for it (uv pip compile --python-platform aarch64-manylinux_2_17).
const ARM_ERROR = `warning: something uv has to say
  × No solution found when resolving dependencies:
  ╰─▶ Because onnxruntime>=1.20.0 has no wheels with a matching platform tag (e.g., \`manylinux_2_17_aarch64\`) and you require onnxruntime>=1.20, we can conclude that your requirements are unsatisfiable.

      hint: Wheels are available for \`onnxruntime\` (v1.31.1) on the following platforms: \`manylinux_2_28_aarch64\`, \`manylinux_2_28_x86_64\``;

const stubTool = log => `#!/bin/sh
echo "$@ | PATH=$PATH | SWELL_UV=$SWELL_UV" >> ${log}
[ "$1" = worker ] && exec sleep 30
[ "$1" = artists ] && echo found 1 songs
exit 0
`;
// A fake uv: logs its arguments and environment, then does what the mode file says.
function fakeUv(l, mode, log, toolLog) {
    write(mode, 'ok');
    write(`${l.uv}`, `#!/bin/sh
echo "$@ | $UV_TOOL_DIR | $UV_TOOL_BIN_DIR | $UV_PYTHON_INSTALL_DIR | $UV_PYTHON_PREFERENCE | $UV_CACHE_DIR" >> ${log}
case "$(cat ${mode})" in
fail) cat ${mode}.text; exit 1;;
slow) exec sleep 30;;
esac
echo Resolved 2 packages
mkdir -p "$UV_TOOL_BIN_DIR"
case "$*" in *${NAME}_prep*) cat > "$UV_TOOL_BIN_DIR/${NAME}-prep" <<'STUB'
${stubTool(toolLog)}STUB
chmod +x "$UV_TOOL_BIN_DIR/${NAME}-prep";; esac
`, true);
}

const wheelDir = `${tmp}/ext/${NAME}@kendell.dev/prep`;
// The helper the runner counts songs with. The real one has its own tests: here what's asked for stands in for the whole list.
write(`${tmp}/ext/${NAME}@kendell.dev/helper/lyrics-tool.js`, `import GLib from 'gi://GLib';
let n = 0;
try {
    n = JSON.parse(new TextDecoder().decode(GLib.file_get_contents('${tmp}/data/${NAME}/requests.json')[1])).length;
} catch (e) {
    // none
}
print(JSON.stringify({count: n}));
`);
write(`${wheelDir}/${NAME}_prep-0.1.0-py3-none-any.whl`, 'wheel');
const hasFfmpeg = n => n === 'ffmpeg' ? '/usr/bin/ffmpeg' : findTool(n);

async function pure() {
    const l = layout('/r');
    const prep = installStep(l, '/x@y/w.whl');
    check('an update can\'t download', updateStep(l, '/w.whl').argv.includes('--offline') && updateStep(l, '/w.whl').argv.includes('--no-deps'));
    check('install line is just the wheel', prep.argv.at(-1) === '/x@y/w.whl');
    check('platform failure recognized', classifyFailure(ARM_ERROR) === 'platform');
    check('network failure recognized', classifyFailure('error: Failed to fetch: `https://pypi.org/simple/numpy`') === 'network');
    check('disk failure recognized', classifyFailure('No space left on device (os error 28)') === 'disk');
    const summary = errorSummary(ARM_ERROR.split('\n'));
    check('error summary keeps the start and the end, drops warnings', summary.startsWith('× No solution') && summary.includes('hint: Wheels') && !summary.includes('warning'));
    const _ = s => s;
    const base = {consented: true, ready: true, external: false, now: 1000};
    const run = {state: 'ready', updated: 999};
    check('words: preparing', prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'working', done: 2, queued: 10}}, _).text === 'Preparing 3 of 12 songs');
    const looking = st => prepView({...base, run: {...run, search: true}, search: st && {...st, updated: base.now}}, _).text;
    check('words: looking, before there is anything to say', looking(null) === 'Looking for songs');
    check('words: looking, one artist', looking({state: 'searching', artist: 'Madeon', artist_index: 1, artists: 1, found: 12}) === 'Looking for songs by Madeon: 12 found so far');
    check('words: looking, several artists', looking({state: 'searching', artist: 'Madeon', artist_index: 2, artists: 5, found: 0}) === 'Looking for songs by Madeon, artist 2 of 5');
    const idle = {...base, run, status: {state: 'idle', done: 5, queued: 0}};
    check('words: an idle worker with nothing on disk isn\'t a success', prepView(idle, _).text === 'Nothing prepared yet', prepView(idle, _).text);
    check('words: counts what\'s there', prepView({...idle, prepared: 12}, _).text === '12 songs prepared');
    check('words: one song', prepView({...idle, prepared: 1}, _).text === '1 song prepared');
    const stat = {...idle, target: 'artists'};
    const results = {Disphing: {found: 30, songs: [['Disphing', 'a'], ['Disphing', 'b'], ['Disphing', 'c']]}};
    check('words: per artist', prepView({...stat, stats: artistStats(['Disphing'], results, (a, t) => t !== 'c')}, _).text === 'Disphing: 2 of 30 prepared');
    check('words: nothing found says so', prepView({...stat, stats: artistStats(['Disphing'], {Disphing: {found: 0, songs: []}}, () => false)}, _).text === 'No songs found for Disphing');
    check('words: never searched isn\'t "nothing found"', prepView({...stat, stats: artistStats(['Disphing'], {}, () => false)}, _).text === 'Nothing prepared yet');
    check('words: empty list asks for one', prepView({...stat, stats: []}, _).text === 'Add an artist above');
    const song = {artist: 'Disphing', title: 'incentive', reason: 'no matching audio', detail: 'trace'};
    const oneFailed = prepView({...idle, failedSongs: [song]}, _);
    check('words: a failed song says which and why', oneFailed.text.endsWith('1 couldn\'t be prepared: Disphing - incentive: no matching audio') && oneFailed.retry && oneFailed.copy.includes('trace'), oneFailed.text);
    const many = prepView({...idle, failedSongs: [song, song, song, song]}, _);
    check('words: a short list', many.text.includes('4 couldn\'t be prepared') && many.text.includes('and 1 more'), many.text);
    const whileWorking = prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'working', done: 0, queued: 5}, failedSongs: [song]}, _);
    check('words: while working it stays short', whileWorking.text === 'Preparing 1 of 5 songs, 1 couldn\'t be prepared' && !!whileWorking.copy, whileWorking.text);
    const stopped = prepView({...idle, status: {state: 'blocked', kind: 'setup', message: 'word timing: no build', detail: 'trace'}}, _);
    check('words: setup trouble is one stop, not failed songs', stopped.text.includes('won\'t load') && stopped.text.includes('no build') && stopped.retry && !stopped.text.includes('couldn\'t be prepared'), stopped.text);
    const staged = prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'working', done: 0, queued: 5, current: 'Disphing - incentive', stage: 'downloading'}}, _);
    check('words: the song and its stage', staged.text === 'Preparing 1 of 5 songs\nDisphing - incentive: downloading', staged.text);
    const net = prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'paused', kind: 'network', until: 1300, message: 'x'}}, _);
    check('words: network trouble waits and says so', net.text === 'Can\'t reach the network: trying again in 5 min', net.text);
    const crashed = prepView({...idle, run: {...run, exits: {artists: {code: 1, line: 'TimeoutError: lrclib keeps failing'}, worker: {code: 0}}}}, _);
    check('words: a crash shows its last line, with copy and retry', crashed.text === 'The search for songs failed: TimeoutError: lrclib keeps failing' && crashed.retry && crashed.copy.includes('prep.log'), crashed.text);
    const gone = {...base, run: {...run, updated: base.now}, status: {state: 'working', current: 'old song', stage: 'downloading', done: 3, queued: 39}, workerAlive: false, queued: 39};
    check('words: a status from a dead worker isn\'t shown', !/Preparing|old song|downloading/.test(prepView(gone, _).text), prepView(gone, _).text);
    check('words: there are never bare songs waiting', !/songs waiting$/.test(prepView(gone, _).text) && prepView(gone, _).text === 'Starting: 39 songs to prepare', prepView(gone, _).text);
    check('words: an old paused status isn\'t current either', !/YouTube/.test(prepView({...gone, status: {state: 'paused', message: 'YouTube asked us to stop'}}, _).text));
    check('words: disabled or locked', prepView({...gone, run: {...run, disabled: true}}, _).text === 'Paused while Swell is off: 39 songs to prepare');
    check('words: a run file nobody is updating means the same', prepView({...gone, run: {...run, updated: base.now - 1000}}, _).text.startsWith('Paused while Swell is off'));
    check('words: restarting', prepView({...gone, run: {...run, updated: base.now, restartAt: base.now + 30}}, _).text === 'The worker stopped unexpectedly: trying again in 30 s');
    check('words: waiting on lrclib', prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'waiting', until: base.now + 180}}, _).text === 'Waiting for lrclib: next try in 3 min');
    check('words: a worker from a terminal counts', prepView({...base, run, workerAlive: true, status: {state: 'working', done: 0, queued: 2}}, _).text === 'Preparing 1 of 2 songs');
    check('words: the size cap stays', prepView({...gone, status: {state: 'stopped', message: 'size cap reached (2 GB)'}}, _).text === 'size cap reached (2 GB)');
    check('words: paused says why', prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'paused', message: 'YouTube asked us to stop: waiting 30 min'}}, _).text.startsWith('YouTube'));
    const slowed = prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'paused', kind: 'youtube', until: base.now + 1140, message: 'YouTube asked us to stop: waiting 30 min'}}, _);
    check('words: YouTube\'s pause counts down, rather than saying 30 min for 30 min', slowed.text === 'YouTube asked us to slow down: trying again in 19 min', slowed.text);
    const nowhere = prepView({...base, run: {...run, worker: 'worker'}, status: {state: 'working', done: 2, queued: 9, no_audio: 3}}, _);
    check('words: songs with nothing on YouTube are counted, so a shrinking total has a reason', nowhere.text === 'Preparing 3 of 11 songs, 3 not on YouTube', nowhere.text);
    const platform = prepView({...base, ready: false, run: {state: 'failed', kind: 'platform', error: 'real error'}}, _);
    check('words: platform failure is plain, keeps the real error, offers no claim', platform.text.includes('can\'t run on this computer') && platform.text.includes('ONNX Runtime') && platform.text.includes('real error') && platform.retry);
    const blocked = prepView({...base, ready: false, run: {state: 'blocked', command: 'sudo apt install ffmpeg'}}, _);
    check('words: ffmpeg is one sentence and a copy', blocked.copy === 'sudo apt install ffmpeg' && !blocked.text.includes('\n'));
    const stale = prepView({...base, ready: false, run: {state: 'working', phase: 'prep', updated: 900}}, _);
    check('words: a setup that died says so', stale.text.includes('stopped partway') && !stale.busy);
    const live = prepView({...base, ready: false, run: {state: 'working', phase: 'prep', updated: 999, bytes: 640e6}}, _);
    check('words: live progress', live.busy && live.cancel && live.text.includes('640 MB'));
    check('words: no OK yet, no download implied', prepView({...base, consented: false, ready: false}, _).text.includes('switch it off'));
    const paths = removablePaths(p => `/d/${p}`, p => `/c/${p}`);
    check('remove stays inside prep\'s own paths', paths.every(p => /^\/(d|c)\/./.test(p)) && !paths.includes('/c/idx') && paths.includes('/d/runtime'));
}

function makeSetup(name, extra = {}) {
    const root = `${tmp}/${name}`, l = layout(root);
    const mode = `${tmp}/${name}.mode`, log = `${tmp}/${name}.log`;
    fakeUv(l, mode, log, `${tmp}/${name}.tool`);
    const setup = new PrepSetup({root, wheelDir, find: hasFfmpeg, heartbeatMs: 50, ...extra});
    return {setup, root, l, mode, log};
}

async function setupFlow() {
    let t = makeSetup('ok');
    write(`${t.root}/cache/copy`, 'a second copy');
    t.setup.start();
    check('setup finishes', await until(() => t.setup.status.state === 'ready'), t.setup.status.error ?? '');
    const log = read(t.log);
    check('private directories, never ~/.local', log.includes(`${t.root}/tools | ${t.root}/bin | ${t.root}/python | only-managed | ${t.root}/cache`));
    check('installs the tool, nothing extra', log.includes(`${NAME}_prep`) && !log.includes('--excludes') && !log.includes('['));
    const tool = read(`${tmp}/ok.tool`);
    check('models are a setup step, after the install', tool.includes('setup-models'), tool);
    const steps1 = read(`${tmp}/ok.tool`);
    check('yt-dlp goes back in the cache last', steps1.indexOf('setup-models') < steps1.indexOf('check-ytdlp'), steps1);
    check('uv\'s cache goes', !GLib.file_test(`${t.root}/cache/copy`, GLib.FileTest.EXISTS));
    check('ready knows the wheel', await t.setup.isReady() && t.setup.status.installed.endsWith('.whl'));

    t = makeSetup('fail');
    write(t.mode, 'fail');
    write(`${t.mode}.text`, ARM_ERROR);
    t.setup.start();
    await until(() => t.setup.status.state === 'failed');
    check('failure: platform, with the real error', t.setup.status.kind === 'platform' && t.setup.status.error.includes('No solution found'), t.setup.status.kind);
    check('failure: not ready', !await t.setup.isReady());

    t = makeSetup('slow', {heartbeatMs: 30});
    write(t.mode, 'slow');
    let changes = 0;
    t.setup.onChange = () => changes++;
    t.setup.start();
    await until(() => t.setup.proc && read(t.log));
    await wait(200);
    check('heartbeat while uv says nothing', changes > 3 && t.setup.status.state === 'working', `${changes} updates, ${t.setup.status.bytes} bytes`);
    t.setup.cancel();
    check('cancel stops it', await until(() => t.setup.status.state === 'cancelled' && !t.setup.running));
    write(t.mode, 'ok');
    t.setup.start();
    check('it can start again after a cancel', await until(() => t.setup.status.state === 'ready'));

    // Cancel between steps must not go on to run uv: a stubbed wheel lookup is that gap.
    t = makeSetup('between');
    const lookup = t.setup.wheel.bind(t.setup);
    t.setup.wheel = async () => {
        t.setup.cancel();
        return lookup();
    };
    t.setup.start();
    await until(() => t.setup.status.state === 'cancelled');
    check('cancel between steps runs nothing more', !read(t.log));

    // A failure loading the models is a setup failure: one error, and not ready.
    t = makeSetup('badmodels');
    const bin = `${t.root}/bin/${NAME}-prep`;
    write(bin, '#!/bin/sh\necho "error: word timing: no build" >&2\nexit 1\n', true);
    const steps = t.setup._step.bind(t.setup);
    // uv would replace the stub, so keep the failing one in place across the install steps.
    t.setup._step = (argv, env) => argv[0] === bin ? steps(argv, env) : Promise.resolve();
    t.setup.start();
    await until(() => t.setup.status.state === 'failed');
    check('a model failure fails setup, with the real error', t.setup.status.error?.includes('word timing: no build') && !await t.setup.isReady(), t.setup.status.error);
    t.setup.status = {state: 'ready', installed: `${NAME}_prep-0.1.0-py3-none-any.whl`};
    check('an install from before this step sets up again', !await t.setup.isReady());

    // A new wheel. Same dependencies: our package only, and nothing downloaded. Other dependencies, or a failed check: in full.
    const wheels = `${tmp}/wheels`;
    write(`${wheels}/${NAME}_prep-0.1.0-py3-none-any.whl`, 'wheel');
    const release = (sha, requires) => write(`${wheels}/wheel.json`, JSON.stringify({sha256: sha, requires}));
    const updating = (name, status) => {
        const u = makeSetup(name, {wheelDir: wheels});
        u.setup.status = {state: 'ready', models: BACKEND.asr, ...status};
        write(`${u.root}/bin/${NAME}-prep`, `#!/bin/sh\necho "$1" >> ${u.log}.tool\nexit 0\n`, true);
        const argvs = [], real = u.setup._step.bind(u.setup);
        u.setup._step = (argv, env) => {
            argvs.push(argv.join(' '));
            return argv[0].endsWith(`${NAME}-prep`) ? real(argv, env) : Promise.resolve();
        };
        return {...u, argvs};
    };
    const untilDone = u => until(() => !u.setup.running && ['ready', 'failed'].includes(u.setup.status.state));
    release('new', 'deps');
    let u = updating('sameDeps', {installed: 'old', requires: 'deps'});
    check('a new wheel isn\'t ready', !await u.setup.isReady());
    u.setup.start();
    await untilDone(u);
    check('same dependencies: only our package', u.argvs.length === 2 && u.argvs[0].includes('pip install --offline --no-cache --no-deps --reinstall') && u.argvs[1].includes('setup-models'), u.argvs.join(' | '));
    check('and it\'s ready, on the new wheel', u.setup.status.state === 'ready' && u.setup.status.installed === 'new' && await u.setup.isReady());
    check('nothing fetched, and the cache left alone', !u.argvs.some(a => a.includes('tool install') || a.includes('check-ytdlp')));
    u = updating('otherDeps', {installed: 'old', requires: 'olddeps'});
    u.setup.start();
    await untilDone(u);
    check('other dependencies: a full install', u.argvs.some(a => a.includes('tool install')) && !u.argvs.some(a => a.includes('pip install')), u.argvs.join(' | '));
    u = updating('badUpdate', {installed: 'old', requires: 'deps'});
    {
        const b = `${u.root}/bin/${NAME}-prep`, c = `${tmp}/bad.count`;
        write(b, `#!/bin/sh\necho "$1" >> ${c}\nif [ "$1" = setup-models ] && [ "$(grep -c setup-models ${c})" = 1 ]; then echo "error: word timing broke" >&2; exit 1; fi\nexit 0\n`, true);
        u.setup.start();
        await untilDone(u);
        check('a failed check: then a full install', u.setup.status.state === 'ready' && u.argvs.some(a => a.includes('pip install')) && u.argvs.some(a => a.includes('tool install')), u.argvs.join(' | '));
    }
    u = updating('netUpdate', {installed: 'old', requires: 'deps'});
    write(`${u.root}/bin/${NAME}-prep`, '#!/bin/sh\necho "error: Connection refused" >&2\nexit 1\n', true);
    u.setup.start();
    await untilDone(u);
    check('a network failure on the check: no full install', u.setup.status.state === 'failed' && u.setup.status.kind === 'network' && !u.argvs.some(a => a.includes('tool install')), u.argvs.join(' | '));
    check('no download in the row', !prepView({run: {state: 'working', phase: 'update', bytes: 9e8, updated: 5}, consented: true, ready: false, now: 5}, s => s).text.includes('MB'));

    // A network failure during the model step: one install, and it says so.
    t = makeSetup('netfail');
    {
        const b = `${t.root}/bin/${NAME}-prep`;
        write(b, '#!/bin/sh\necho "error: Connection refused" >&2\nexit 1\n', true);
        const real = t.setup._step.bind(t.setup);
        let installs = 0;
        t.setup._step = (argv, env) => {
            if (argv[0] === b)
                return real(argv, env);
            installs++;
            return Promise.resolve();
        };
        t.setup.start();
        await until(() => t.setup.status.state === 'failed');
        check('network failure: one install, shown as network', installs === 1 && t.setup.status.kind === 'network', `${installs} ${t.setup.status.kind}`);
    }

    t = makeSetup('killed');
    write(t.mode, 'slow');
    t.setup.start();
    await until(() => read(t.log));
    t.setup.destroy();
    await wait(100);
    check('disable leaves it marked unfinished', t.setup.status.state === 'working' && t.setup.status.interrupted);

    t = makeSetup('noff', {find: () => null});
    t.setup.start();
    await until(() => t.setup.status.state === 'blocked');
    check('no ffmpeg: blocked with a command, nothing run', t.setup.status.command?.includes('ffmpeg') && !read(t.log));
    t.setup.find = hasFfmpeg;
    t.setup.cancel();

    t = makeSetup('nowheel', {wheelDir: `${tmp}/nowhere`});
    t.setup.start();
    await until(() => t.setup.status.state === 'failed');
    check('no bundled wheel says so', t.setup.status.kind === 'nowheel');
}

async function download() {
    const www = `${tmp}/www`;
    write(`${www}/pack/uv`, `#!/bin/sh\nmkdir -p "$UV_TOOL_BIN_DIR"; printf '#!/bin/sh\\n' > "$UV_TOOL_BIN_DIR/${NAME}-prep"; chmod +x "$UV_TOOL_BIN_DIR/${NAME}-prep"\n`, true);
    GLib.spawn_sync(www, ['tar', '-czf', 'uv.tar.gz', 'pack'], null, GLib.SpawnFlags.SEARCH_PATH, null);
    const sum = GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, GLib.file_get_contents(`${www}/uv.tar.gz`)[1]);
    const server = Gio.Subprocess.new(['python3', '-m', 'http.server', '--bind', '127.0.0.1', '18765', '-d', www], Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
    await wait(700);
    const options = extra => ({wheelDir, find: hasFfmpeg, arch: 'x86_64', url: () => 'http://127.0.0.1:18765/uv.tar.gz', ...extra});

    let s = new PrepSetup(options({root: `${tmp}/dl-good`, builds: {x86_64: {target: 't', sha256: sum}}}));
    s.start();
    await until(() => ['ready', 'failed'].includes(s.status.state));
    check('private uv: downloaded, checked, unpacked, used', s.status.state === 'ready', s.status.error ?? '');

    s = new PrepSetup(options({root: `${tmp}/dl-bad`, builds: {x86_64: {target: 't', sha256: '0'.repeat(64)}}}));
    s.start();
    await until(() => s.status.state === 'failed');
    check('private uv: wrong checksum is refused and never unpacked', s.status.kind === 'checksum' && !GLib.file_test(layout(`${tmp}/dl-bad`).uv, GLib.FileTest.EXISTS));

    s = new PrepSetup(options({root: `${tmp}/dl-arch`, arch: 'riscv64'}));
    s.start();
    await until(() => s.status.state === 'failed');
    check('private uv: other processors fail as a platform problem', s.status.kind === 'platform' && s.status.error.includes('riscv64'));

    s = new PrepSetup(options({root: `${tmp}/dl-404`, url: () => 'http://127.0.0.1:18765/none', builds: {x86_64: {target: 't', sha256: sum}}}));
    s.start();
    await until(() => s.status.state === 'failed');
    check('private uv: a failed download is a network failure', s.status.kind === 'network', s.status.error);
    server.force_exit();
}

function fakeSettings(values) {
    return {
        get_boolean: k => !!values[k], get_string: k => values[k] ?? '', get_double: k => values[k] ?? 2,
        get_strv: k => values[k] ?? [], values,
    };
}

async function runner() {
    const name = 'runner', root = `${tmp}/${name}`, toolLog = `${tmp}/${name}.tool`;
    write(`${tmp}/data/${NAME}/requests.json`, '[{"artist":"a","title":"b"}]');
    const t = makeSetup(name);
    const s = fakeSettings({'prepare-quality': 'fast', artists: ['Madeon']});
    const r = new PrepRunner(s, `${tmp}/ext/${NAME}@kendell.dev`, {root, wheelDir, find: hasFfmpeg, heartbeatMs: 50});
    await r.start();
    s.values['auto-prepare'] = true;
    await r.reconcile();
    await wait(150);
    check('no OK, no download', !read(t.log) && r.setup.status.state === 'idle');
    s.values['prepare-consent'] = BACKEND.consent;
    s.values['prepare-artists-on'] = true;
    await r.prepareArtists();
    await r.reconcile();
    check('after the OK it sets itself up', await until(() => r.setup.status.state === 'ready'), r.setup.status.error ?? '');
    check('then prepares the artists without being asked again', await until(() => read(toolLog).includes('worker')));
    const calls = read(toolLog);
    check('artists first, with the worker after', calls.indexOf('artists Madeon') >= 0 && calls.indexOf('artists Madeon') < calls.indexOf('worker'));
    check('worker sees private uv, for yt-dlp', calls.includes(`PATH=${root}/bin:${tmp}/home/.local/bin:`) && calls.includes('SWELL_UV='));
    check('worker takes no backend flag', !calls.includes('--asr'), calls);
    await until(() => JSON.parse(read(`${tmp}/data/${NAME}/prep-run.json`) || '{}').worker === 'worker');
    check('status file names the worker', JSON.parse(read(`${tmp}/data/${NAME}/prep-run.json`)).state === 'ready');
    const proc = r.proc;
    s.values['auto-prepare'] = s.values['prepare-artists-on'] = false;
    await r.reconcile();
    check('switches off: the worker stops', await until(() => proc.get_identifier() === null) && r.worker === null);

    // A crash in the search: non-zero, last line on record and in the log, and the worker still runs for what's queued.
    const crashRoot = `${tmp}/crash`;
    write(`${crashRoot}/bin/${NAME}-prep`, `#!/bin/sh
echo "$1" >> ${tmp}/crash.tool
if [ "$1" = artists ]; then echo working; echo found 1 songs; echo "TimeoutError: lrclib keeps failing" >&2; exit 1; fi
exit 0
`, true);
    const crash = new PrepRunner(fakeSettings({'prepare-artists-on': true, 'prepare-consent': BACKEND.consent, 'prepare-quality': 'fast', artists: ['Disphing']}), `${tmp}/ext/${NAME}@kendell.dev`, {root: crashRoot, wheelDir, find: hasFfmpeg});
    crash.setup.status = {state: 'ready', installed: `${NAME}_prep-0.1.0-py3-none-any.whl`, models: BACKEND.asr};
    crash.loaded = true;
    await crash.reconcile();
    check('switch on with no answer yet: it searches by itself', await until(() => read(`${tmp}/crash.tool`).includes('artists')));
    check('non-zero exit recorded, with its last line', await until(() => crash.exits.artists?.code === 1) && crash.exits.artists.line === 'TimeoutError: lrclib keeps failing', JSON.stringify(crash.exits));
    await until(() => crash.exits.worker);
    check('a worker exiting fine doesn\'t hide it', crash.exits.artists.code === 1 && crash.exits.worker.code === 0);
    await crash.writes;
    await crash.logWrites;
    check('stdout and stderr both go to the log', read(`${tmp}/cache/${NAME}/prep.log`).includes('[artists] working') && read(`${tmp}/cache/${NAME}/prep.log`).includes('[artists] TimeoutError'));
    const saved = JSON.parse(read(`${tmp}/data/${NAME}/prep-run.json`));
    check('and survive Settings closing, in prep-run.json', saved.exits.artists.code === 1);
    const shown = prepView({run: saved, status: {state: 'idle'}, consented: true, ready: true, now: 0, target: 'artists'}, s => s);
    check('the row shows it instead of a success', shown.text.includes('lrclib keeps failing') && !!shown.copy);
    await until(() => !crash.proc && !crash.searchProc);
    await crash.retryFailed();
    check('Try again repeats it', await until(() => read(`${tmp}/crash.tool`).split('artists').length > 2));
    // Everything from here shares prep-run.json, so this instance has to be finished writing it, as a disable would.
    await until(() => crash.exits.artists?.at && !crash.searchProc && !crash.proc);
    const stopped = [crash.proc, crash.searchProc].filter(Boolean);
    crash.destroy();
    await until(() => stopped.every(p => p.get_identifier() === null));
    await crash.writes;
    const last = read(`${tmp}/data/${NAME}/prep-run.json`);
    await wait(100);
    await crash.writes;
    check('nothing more is written after destroy', read(`${tmp}/data/${NAME}/prep-run.json`) === last);

    write(`${tmp}/data/${NAME}/requests.json`, '[{"artist":"a","title":"b"}]');
    s.values['auto-prepare'] = true;
    write(toolLog, '');
    r.destroy();
    await r.writes;
    const again = new PrepRunner(s, `${tmp}/ext/${NAME}@kendell.dev`, {root, wheelDir, find: hasFfmpeg});
    await again.start();
    check('next enable: songs to prepare start by themselves, no new setup', await until(() => read(toolLog).includes('worker')) && again.setup.status.state === 'ready');
    const p2 = again.proc;
    again.destroy();
    check('disable stops the worker', await until(() => p2.get_identifier() === null));
    await again.writes;

    // A tool put there from a terminal needs no setup and no OK.
    write(`${tmp}/path/${NAME}-prep`, stubTool(`${tmp}/ext.tool`), true);
    check('terminal install is found', externalBinary() === `${tmp}/path/${NAME}-prep`);
    GLib.unlink(`${root}/bin/${NAME}-prep`);
    const ext = new PrepRunner(fakeSettings({'auto-prepare': true, 'prepare-quality': 'fast'}), `${tmp}/ext/${NAME}@kendell.dev`, {root, wheelDir, find: hasFfmpeg});
    await ext.start();
    check('terminal install: worker runs from it', await until(() => read(`${tmp}/ext.tool`).includes('worker')));
    const p3 = ext.proc;
    ext.destroy();
    await until(() => p3.get_identifier() === null);
    await ext.writes;
}

// A sample search someone asked for: it runs with both switches off, and does nothing else.
async function sampleSearch() {
    const root = `${tmp}/asked`, log = `${tmp}/asked.tool`;
    write(`${root}/bin/${NAME}-prep`, `#!/bin/sh
echo "$*" >> ${log}
case "$1" in
samples) echo '[{"artist":"A","title":"T","duration":1,"job":"samples","path":"/s.json"}]' > "$XDG_DATA_HOME/${NAME}/requests.json";;
worker) rm "$XDG_DATA_HOME/${NAME}/requests.json";;
esac
`, true);
    const values = {'prepare-consent': BACKEND.consent, 'prepare-quality': 'fast', 'find-samples': ['/s.json']};
    const s = {...fakeSettings(values), set_strv: (k, v) => {
        values[k] = v;
    }};
    const external = GLib.getenv('PATH');
    GLib.setenv('PATH', `${root}/bin:${external}`, true);
    const r = new PrepRunner(s, `${tmp}/ext/${NAME}@kendell.dev`, {root: `${root}/none`, wheelDir, find: hasFfmpeg});
    await r.start();
    check('asked for: queued, then a worker for only that', await until(() => /samples \/s\.json\nworker .*--only-samples/.test(read(log))), read(log));
    check('the request is taken off the setting', values['find-samples'].length === 0);
    await until(() => !r.proc);
    check('it doesn\'t touch anything else', !read(log).includes('artists'));
    const track = {artist: 'A', title: 'T', album: 'Al', lengthSec: 200, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'};
    await r.onListened(track, true);
    check('counting off: no song is written down', !GLib.file_test(`${tmp}/data/${NAME}/played-songs.json`, GLib.FileTest.EXISTS));
    values['count-plays'] = true;
    await r.onListened(track, true);
    const played = JSON.parse(read(`${tmp}/data/${NAME}/played-songs.json`));
    check('counting on: which song, its album and video, and nothing about when', JSON.stringify(played['A\nT']) === JSON.stringify({artist: 'A', title: 'T', album: 'Al', length: 200, video: 'dQw4w9WgXcQ'}), JSON.stringify(played));
    // Played on YouTube: the request says which upload, so preparing it is one look rather than a search.
    values['auto-prepare'] = true;
    await r.onListened(track, false);
    await r.adds;
    check('played on YouTube: the request names that video', read(log).includes('add A T --duration 200 --video dQw4w9WgXcQ'), read(log));
    write(`${root}/bin/${NAME}-prep`, `#!/bin/sh\necho "$*" >> ${log}\ncase "$*" in *--video*) exit 2;; esac\n`, true);
    write(log, '');
    await r.onListened(track, false);
    await r.adds;
    check('a swell-prep from before --video still gets the song', /--video dQw4w9WgXcQ\nadd A T --duration 200\n/.test(read(log)), read(log));
    r.destroy();
    await r.writes;
    GLib.setenv('PATH', external, true);
}

// The search and the worker side by side, with a stub tool that says when each ran.
async function lanes() {
    const root = `${tmp}/lanes`, log = `${tmp}/lanes.tool`, gate = `${tmp}/lanes.gate`;
    write(`${tmp}/data/${NAME}/requests.json`, '[{"artist":"a","title":"b"}]');
    write(`${root}/bin/${NAME}-prep`, `#!/bin/sh
echo "$1 start" >> ${log}
case "$1" in
artists) echo found 2 songs; while [ ! -e ${gate} ]; do sleep 0.02; done; if [ -e ${gate}.fail ]; then echo "search broke" >&2; exit 1; fi; echo "artists end" >> ${log};;
worker) exec sleep 30;;
esac
`, true);
    const values = {'prepare-artists-on': true, 'prepare-consent': BACKEND.consent, 'prepare-quality': 'fast', artists: ['A', 'B']};
    const make = () => {
        const r = new PrepRunner(fakeSettings(values), `${tmp}/ext/${NAME}@kendell.dev`, {root, wheelDir, find: hasFfmpeg});
        r.setup.status = {state: 'ready', installed: `${NAME}_prep-0.1.0-py3-none-any.whl`, models: BACKEND.asr};
        r.loaded = true;
        r.artistsChecked = true;
        return r;
    };
    let r = make();
    await r.prepareArtists();
    check('lanes: the worker starts before the search ends', await until(() => read(log).includes('worker start')) && !read(log).includes('artists end') && !!r.searchProc && !!r.proc);
    await r.writes;
    const run = JSON.parse(read(`${tmp}/data/${NAME}/prep-run.json`));
    check('lanes: both show as running', run.search === true && run.worker === 'worker');
    const row = prepView({run, status: {state: 'working', done: 2, queued: 10}, consented: true, ready: true, now: 0}, _ => _);
    check('lanes: the row says both', row.text === 'Preparing 3 of 12 songs, still looking for more' && row.busy, row.text);
    const gap = prepView({run, status: {state: 'looking', done: 0, queued: 0}, consented: true, ready: true, now: 0, target: 'artists', stats: []}, _ => _);
    check('lanes: nothing yet during a search doesn\'t read as finished', gap.text === 'Looking for songs' && gap.busy, gap.text);
    const asked = r.searchProc;
    await r.prepareArtists();
    check('lanes: asking again doesn\'t start a second search', r.searchProc === asked);
    const search = r.searchProc, work = r.proc;
    values['prepare-artists-on'] = false;
    await r.reconcile();
    check('lanes: turning off stops both', await until(() => search.get_identifier() === null && work.get_identifier() === null) && !r.proc && !r.searchProc);
    check('lanes: being stopped isn\'t a crash', !r.exits.artists?.code && !r.exits.worker?.code);
    await r.writes;

    values['prepare-artists-on'] = true;
    write(log, '');
    r = make();
    write(`${gate}.fail`, '');
    await r.prepareArtists();
    await until(() => !!r.proc);
    const w = r.proc;
    write(gate, '');
    check('lanes: a search failing midway shows as a failure', await until(() => r.exits.artists?.code === 1) && r.exits.artists.line === 'search broke');
    check('lanes: and leaves the worker preparing what it found', r.proc === w && w.get_identifier() !== null);
    await r.setPaused(true);
    check('lanes: battery stops the worker too', await until(() => w.get_identifier() === null));
    r.destroy();
    await r.writes;
}

// Songs to prepare never sit with nothing working on them, and the log says why.
async function keepsGoing() {
    const root = `${tmp}/going`, log = `${tmp}/going.tool`, prepLog = `${tmp}/cache/${NAME}/prep.log`;
    const requestsFile = `${tmp}/data/${NAME}/requests.json`, statusFile = `${tmp}/data/${NAME}/prep-status.json`;
    const tool = body => write(`${root}/bin/${NAME}-prep`, `#!/bin/sh\necho "$1" >> ${log}\ncase "$1" in\n${body}\nesac\n`, true);
    const started = () => read(log).split('\n').filter(l => l === 'worker').length;
    const values = {'auto-prepare': true, 'prepare-consent': BACKEND.consent, 'prepare-quality': 'fast', artists: []};
    const make = (extra = {}) => {
        const r = new PrepRunner(fakeSettings(values), `${tmp}/ext/${NAME}@kendell.dev`, {root, wheelDir, find: hasFfmpeg, crashDelaysS: [0.05, 0.05], checkSeconds: 1, ...extra});
        r.setup.status = {state: 'ready', installed: `${NAME}_prep-0.1.0-py3-none-any.whl`, models: BACKEND.asr};
        r.loaded = true;
        r.artistsChecked = true;
        return r;
    };
    const finish = async r => {
        const p = r.proc;
        r.destroy();
        if (p)
            await until(() => p.get_identifier() === null);
        await r.writes;
        await r.logWrites;
        write(log, '');
    };
    write(requestsFile, '[{"artist":"a","title":"b"}]');
    write(statusFile, '{"state":"working"}');

    tool('worker) exec sleep 30;;');
    let r = make();
    await r.reconcile();
    await until(() => !!r.proc);
    const first = r.proc;
    first.send_signal(9);
    check('a worker killed mid-song restarts', await until(() => r.proc && r.proc !== first), String(started()));
    await r.logWrites;
    check('the log says it died and why it restarted', read(prepLog).includes('[runner] the worker exited: killed by signal 9') && read(prepLog).includes('restarting the worker') && read(prepLog).includes('it died 1 times'));
    check('and the song is told about', read(log).includes('crashed'));
    await finish(r);

    tool('worker) exit 1;;');
    r = make();
    await r.reconcile();
    check('a worker that keeps dying gives up, not forever', await until(() => r.crashes === 3 && !r.proc && !r.restartTimer), String(r.crashes));
    const before = started();
    await new Promise(res => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1300, () => {
        res();
        return GLib.SOURCE_REMOVE;
    }));
    check('and the self-check respects that', started() === before);
    await finish(r);

    tool('worker) exit 3;;');
    r = make();
    await r.reconcile();
    await until(() => r.exits.worker?.code === 3);
    await r.logWrites;
    const stops = started();
    let counted = 0;
    const count = r._count;
    r._count = () => {
        counted++;
        return count.call(r);
    };
    await wait(1300);
    check('and doesn\'t work out the list each minute meanwhile', counted === 0, String(counted));
    check('a stop over setup or the disk stays stopped until Try again', stops === 1 && started() === 1, String(started()));
    await r.retryFailed();
    check('Try again starts it', await until(() => started() === 2));
    await finish(r);

    // Another worker holds worker.lock: exit 0, no status written. No tight loop; the self-check comes back to it.
    tool('worker) exit 0;;');
    r = make();
    await r.reconcile();
    await wait(300);
    check('exit 0 with a stale status doesn\'t spin', started() === 1, String(started()));
    check('the self-check looks again', await until(() => started() === 2));
    await finish(r);

    // The search finishing leaves songs, with no "queued" line along the way.
    tool('worker) exec sleep 30;;\nartists) exit 0;;');
    values['prepare-artists-on'] = true;
    values.artists = ['A'];
    r = make();
    await r.prepareArtists();
    check('a search ending with songs to prepare starts a worker', await until(() => !!r.proc));
    await finish(r);
    values['prepare-artists-on'] = false;
    values.artists = [];

    // The search comes round by itself on the same check, with no logout, and only for what's come due.
    tool(`worker) exec sleep 30;;\nartists) echo "$*" >> ${log}.args; exit 0;;`);
    values['prepare-artists-on'] = true;
    values.artists = ['A'];
    write(`${log}.args`, '');
    r = make({refreshSeconds: 0.5});
    await r.reconcile();
    // yt-dlp is allowed: swell-prep only searches YouTube for an artist whose last search is a week old (UPLOADS_FRESH_S).
    check('it looks for what has come due, by itself', await until(() => read(`${log}.args`).includes('artists A'), 5000), read(`${log}.args`));
    check('and remembers when, across a restart', Math.abs(JSON.parse(read(`${tmp}/data/${NAME}/prep-run.json`)).refreshedAt - Date.now() / 1000) < 30);
    await finish(r);
    write(`${log}.args`, '');
    r = make({refreshSeconds: 3600});
    await r.reconcile();
    await wait(1300);
    check('not before it\'s time', read(`${log}.args`) === '');
    await finish(r);
    values['prepare-artists-on'] = false;
    values.artists = [];

    // Something changing with no one telling it, like a sidecar someone deleted: the self-check finds it, without running anything until then.
    write(requestsFile, '[]');
    tool('worker) exec sleep 30;;');
    r = make();
    await r.reconcile();
    await wait(200);
    check('nothing to do: no worker', !r.proc);
    write(requestsFile, '[{"artist":"a","title":"b"}]');
    check('a change on disk gets a worker within a check', await until(() => !!r.proc, 3000));
    await finish(r);

    // An empty artist list asked for: what there is doesn't wait on it.
    r = make();
    r.pendingArtists = true;
    await r.reconcile();
    check('pending artists with nobody listed still works through what there is', await until(() => !!r.proc));

    // Lock and unlock.
    const locked = r.proc;
    r.destroy();
    await until(() => locked.get_identifier() === null);
    await r.writes;
    const saved = JSON.parse(read(`${tmp}/data/${NAME}/prep-run.json`));
    check('locked: says so, and a stale worker isn\'t shown', prepView({run: saved, status: {state: 'working', queued: 1}, workerAlive: false, queued: 1, consented: true, ready: true, now: saved.updated}, s => s).text.startsWith('Paused while Swell is off'));
    r = new PrepRunner(fakeSettings(values), `${tmp}/ext/${NAME}@kendell.dev`, {root, wheelDir, find: hasFfmpeg, checkSeconds: 1});
    await r.start();
    check('unlocked: it resumes', await until(() => !!r.proc));
    await finish(r);

    // Battery resumes, and an update re-running setup comes back to the songs.
    r = make();
    await r.setPaused(true);
    await wait(150);
    check('paused: nothing starts', !r.proc);
    await r.setPaused(false);
    check('resumed', await until(() => !!r.proc));
    await finish(r);
    write(requestsFile, '[]');
    await wait(1200);
    r = make();
    await r.reconcile();
    await wait(200);
    check('nothing to prepare starts nothing', !r.proc);
    await finish(r);
    write(requestsFile, '[{"artist":"a","title":"b"}]');
}

await pure();
await setupFlow();
await download();
await runner();
await sampleSearch();
await lanes();
await keepsGoing();
print(`${passed} passed, ${failed} failed`);
if (failed)
    imports.system.exit(1);
