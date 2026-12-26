// gjs -m tests/power.test.js — battery behaviour with a stubbed power source: a private D-Bus standing in for UPower and
// power-profiles-daemon, and a stub tool.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// A private session bus for the stub services, and it goes when this exits.
if (!GLib.getenv('SWELL_TEST_TMP')) {
    const dir = GLib.dir_make_tmp('swell-power-XXXXXX');
    const l = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    // GLib reads the XDG variables once at startup, so these have to be set before this process exists.
    for (const [k, v] of [['SWELL_TEST_TMP', dir], ['HOME', `${dir}/home`], ['XDG_DATA_HOME', `${dir}/data`], ['XDG_CACHE_HOME', `${dir}/cache`], ['PATH', `${dir}/path:/usr/bin:/bin`], ['GIO_USE_VFS', 'local']])
        l.setenv(k, v, true);
    const child = l.spawnv(['dbus-run-session', '--', 'gjs', '-m', GLib.filename_from_uri(import.meta.url)[0]]);
    child.wait(null);
    GLib.spawn_command_line_sync(`rm -rf ${dir}`);
    imports.system.exit(child.get_exit_status());
}
const tmp = GLib.getenv('SWELL_TEST_TMP');

const {PowerSource} = await import('../src/core/power.js');
const {KEEP_LEVEL, prepPaused, saveVisuals} = await import('../src/lib/power.js');
const {PrepRunner} = await import('../src/core/prepRunner.js');
const {searchStatusPath} = await import('../src/core/prefetch.js');
const {cacheDir, sha256} = await import('../src/core/io.js');
const {prepView, searchView, BACKEND} = await import('../src/lib/prepPlan.js');
const {NAME} = await import('../src/constants.js');

let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
    print(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
    ok ? passed++ : failed++;
};
const _ = s => s;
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
async function until(fn, ms = 5000) {
    for (let t = 0; t < ms; t += 20) {
        if (fn())
            return true;
        await wait(20);
    }
    return false;
}

function policy() {
    const on = (onBattery, percentage = 80, profile = 'balanced') => ({onBattery, percentage, profile});
    check('mains: never paused', !prepPaused(on(false), false));
    check('battery, switch off: paused', prepPaused(on(true), false));
    check('battery, switch on, charge fine: runs', !prepPaused(on(true), true));
    check('battery, switch on, low: paused', prepPaused(on(true, KEEP_LEVEL - 1), true));
    check('battery with no level known, switch on: runs', !prepPaused(on(true, null), true));
    check('no battery at all behaves like mains', !prepPaused({onBattery: false, percentage: null, profile: null}, false) && !saveVisuals({onBattery: false, profile: null}, true));
    check('save power: on battery', saveVisuals(on(true), true));
    check('save power: in power saver on mains', saveVisuals(on(false, 80, 'power-saver'), true));
    check('save power: not on mains and balanced', !saveVisuals(on(false), true));
    check('save power: setting off wins', !saveVisuals(on(true, 80, 'power-saver'), false));
}

// A stub service on a private bus, so the real proxies and signals run.
async function dbus() {
    let changes = 0;
    const none = new PowerSource(() => changes++, {busType: Gio.BusType.SESSION});
    await wait(200);
    check('no services: nothing changes, and it reads as mains', changes === 0 && !none.state.onBattery && none.state.percentage === null);

    const conn = Gio.bus_get_sync(Gio.BusType.SESSION, null);
    const props = {OnBattery: false, Percentage: 80, ActiveProfile: 'balanced'};
    const xml = (iface, prop, type) => `<node><interface name="${iface}"><property name="${prop}" type="${type}" access="read"/></interface></node>`;
    const serve = (iface, path, prop, type) => {
        const info = Gio.DBusNodeInfo.new_for_xml(xml(iface, prop, type)).interfaces[0];
        conn.register_object(path, info, null, () => new GLib.Variant(type, props[prop]), null);
    };
    const set = (iface, path, prop, type, value) => {
        props[prop] = value;
        conn.emit_signal(null, path, 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
            new GLib.Variant('(sa{sv}as)', [iface, {[prop]: new GLib.Variant(type, value)}, []]));
    };
    serve('org.freedesktop.UPower', '/org/freedesktop/UPower', 'OnBattery', 'b');
    serve('org.freedesktop.UPower.Device', '/org/freedesktop/UPower/devices/DisplayDevice', 'Percentage', 'd');
    serve('org.freedesktop.UPower.PowerProfiles', '/org/freedesktop/UPower/PowerProfiles', 'ActiveProfile', 's');
    const owner = (name, done) => Gio.bus_own_name_on_connection(conn, name, Gio.BusNameOwnerFlags.NONE, done, null);
    owner('org.freedesktop.UPower', () => {});
    owner('org.freedesktop.UPower.PowerProfiles', () => {});
    await wait(200);
    changes = 0;
    const p = new PowerSource(() => changes++, {busType: Gio.BusType.SESSION});
    await until(() => p.state.profile === 'balanced' && p.state.percentage === 80);
    check('reads the current state', !p.state.onBattery && p.state.percentage === 80 && p.state.profile === 'balanced', JSON.stringify(p.state));
    const before = changes;
    set('org.freedesktop.UPower', '/org/freedesktop/UPower', 'OnBattery', 'b', true);
    check('unplugging arrives as a signal, no polling', await until(() => p.state.onBattery) && changes > before, `${changes - before} changes`);
    set('org.freedesktop.UPower.Device', '/org/freedesktop/UPower/devices/DisplayDevice', 'Percentage', 'd', 20);
    check('so does the charge', await until(() => p.state.percentage === 20));
    set('org.freedesktop.UPower.PowerProfiles', '/org/freedesktop/UPower/PowerProfiles', 'ActiveProfile', 's', 'power-saver');
    check('so does the profile', await until(() => p.state.profile === 'power-saver'));
    props.PowerSaveMode = 0;
    serve('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig', 'PowerSaveMode', 'i');
    owner('org.gnome.Mutter.DisplayConfig', () => {});
    await wait(200);
    const screen = new PowerSource(() => {}, {busType: Gio.BusType.SESSION});
    await until(() => screen.values.screenPower === 0);
    check('screen on reads as on', !screen.state.screenOff);
    set('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig', 'PowerSaveMode', 'i', 3);
    check('screen off arrives as a signal', await until(() => screen.state.screenOff));
    screen.destroy();
    p.destroy();
    none.destroy();
}

async function worker() {
    const root = `${tmp}/runtime`;
    const log = `${tmp}/tool.log`;
    write(`${root}/bin/${NAME}-prep`, `#!/bin/sh\necho "$@" >> ${log}\n[ "$1" = worker ] && exec sleep 30\nexit 0\n`, true);
    write(`${tmp}/ext/helper/lyrics-tool.js`, "print(JSON.stringify({count: 2}));");
    const values = {'auto-prepare': true, 'prepare-consent': BACKEND.consent, 'prepare-quality': 'fast'};
    const s = {get_boolean: k => !!values[k], get_string: k => values[k] ?? '', get_double: () => 2, get_strv: () => []};
    const r = new PrepRunner(s, `${tmp}/ext`, {root, wheelDir: `${tmp}/ext/prep`, find: () => '/usr/bin/ffmpeg'});
    r.setup.status = {state: 'ready', installed: 'x.whl', models: BACKEND.asr};
    r.setup.wheel = async () => 'x.whl';
    r.loaded = true;
    await r.reconcile();
    check('on mains the worker runs', await until(() => r.worker === 'worker'));
    const proc = r.proc;
    await r.setPaused(true);
    check('unplugged: the worker stops', await until(() => proc.get_identifier() === null) && r.worker === null);
    await r.writes;
    const run = JSON.parse(read(`${tmp}/data/${NAME}/prep-run.json`));
    check('being paused isn\'t recorded as a crash', !run.exits?.worker?.code, JSON.stringify(run.exits));
    const view = prepView({run, consented: true, ready: true, now: 0}, _);
    check('the row says so', view.text === 'Paused on battery: 2 songs to prepare', view.text);
    r._worker();
    await wait(100);
    check('nothing new starts while paused', r.worker === null);
    await r.prepareArtists();
    check('asking for artists waits too', r.pendingArtists === true);
    r.pendingArtists = false;
    await r.setPaused(false);
    check('plugged in: it resumes by itself', await until(() => r.worker === 'worker'));
    const p2 = r.proc;
    r.destroy();
    await until(() => p2.get_identifier() === null);
    await r.writes;
}

// The artist search runs in the real helper, so this is a real process against a stand-in lrclib, at the real 1.5 s a request.
async function search() {
    const srcDir = GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
    const server = `${tmp}/server`;
    const song = (id, albumName) => ({id, artistName: 'Band', trackName: `Song ${id}`, albumName, duration: 200, plainLyrics: `w ${id}`});
    write(`${server}/records.json`, JSON.stringify([song(1, 'One'), song(2, 'Two'), song(3, 'Three')]));
    // Its discography is known, so the stores aren't asked for it.
    write(cacheDir('albums', `${sha256('band')}.json`), JSON.stringify({at: Date.now(), artist: 'Band', ranked: true, releases: []}));
    const fake = Gio.Subprocess.new(['python3', `${srcDir}/tests/fake_lrclib.py`, server], Gio.SubprocessFlags.NONE);
    await until(() => read(`${server}/port`));
    GLib.setenv(`${NAME.toUpperCase()}_LRCLIB_URL`, `http://127.0.0.1:${read(`${server}/port`)}/api`, true);
    const calls = () => read(`${server}/log`).split('\n').filter(Boolean).length;
    const status = () => JSON.parse(read(searchStatusPath()) || '{}');
    const values = {artists: ['Band'], 'prepare-artists-on': false};
    const s = {get_boolean: k => !!values[k], get_string: () => '', get_double: () => 2, get_strv: k => values[k] ?? []};
    const runner = () => new PrepRunner(s, `${srcDir}/src`, {root: `${tmp}/none`, find: () => null, doubtSeconds: 1});

    let r = runner();
    const searching = r.artistsChanged();
    check('the search starts', await until(() => calls() >= 1, 10_000), read(searchStatusPath()));
    const proc = r.lyricsProc;
    await r.setPaused(true);
    await searching;
    check('unplugged: the search\'s process stops', await until(() => proc.get_identifier() === null) && r.lyricsProc === null);
    const at = calls(), st = status();
    check('partway, unfinished', st.state === 'searching' && at < 4, `${at} requests`);
    await wait(1700);
    check('no more requests while paused', calls() === at);
    check('the row says so, with preparing off too', searchView(st, 0, _, true).text.startsWith('Search paused on battery'));
    await r.artistsChanged();
    check('starting while paused waits', r.lyricsProc === null);
    r.setPaused(false);
    check('plugged in: it runs again', await until(() => r.lyricsProc !== null));
    const second = r.lyricsProc;
    r.destroy();
    check('disabled: it stops', await until(() => second.get_identifier() === null));
    await wait(300);
    r = runner();
    r.resumeLyrics();
    await until(() => status().state === 'done', 20_000);
    // Asked for once each: the artist, the three words for editions, and the three albums. A stop between an answer and saving it asks that one again.
    check('the next one carries on from the same place', calls() <= 9 && status().found === 3, `${calls()} requests, ${status().found} found`);
    await until(() => r.lyricsProc === null);
    await r.resumeLyrics();
    check('a finished search isn\'t run again', r.lyricsProc === null);

    r.provenWrong('Someone Else');
    check('proven wrong about an artist you don\'t follow: nothing to search', !r.doubtTimer);
    for (let i = 0; i < 5; i++)
        r.provenWrong('Band');
    check('proven wrong: one search, soon', await until(() => r.lyricsProc !== null));
    await until(() => r.lyricsProc === null, 10_000);
    r.provenWrong('Band');
    await wait(1500);
    check('and not another for an hour, however many more turn up', r.lyricsProc === null && !!r.doubtTimer);
    r.destroy();
    fake.force_exit();
}

try {
    policy();
    await dbus();
    await worker();
    await search();
} catch (e) {
    check(`threw: ${e.message}`, false, e.stack);
}
print(`${passed} passed, ${failed} failed`);
imports.system.exit(failed ? 1 : 0);
