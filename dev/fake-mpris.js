#!/usr/bin/gjs -m
// A scripted MPRIS player with real timing, for the test rig.
//   gjs -m dev/fake-mpris.js --name fake --mode truncating|precise [--audio song.wav] tracks.json
// tracks.json: [{title, artist, album, length_s, art, url}]
// Commands on stdin: next, prev, pause, play, seek <s>, quit. It logs its true position to stderr on request ("truth").
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLibUnix from 'gi://GLibUnix';

const opts = {name: 'fake', mode: 'precise', audio: null, identity: 'Fake Player', status: 'Playing'};
const rest = [];
for (let i = 0; i < ARGV.length; i++) {
    if (ARGV[i].startsWith('--'))
        opts[ARGV[i].slice(2)] = ARGV[++i];
    else
        rest.push(ARGV[i]);
}
const tracks = JSON.parse(new TextDecoder().decode(GLib.file_get_contents(rest[0])[1]));

const IFACE = `<node>
<interface name="org.mpris.MediaPlayer2">
  <method name="Raise"/><method name="Quit"/>
  <property name="CanQuit" type="b" access="read"/><property name="CanRaise" type="b" access="read"/>
  <property name="HasTrackList" type="b" access="read"/><property name="Identity" type="s" access="read"/>
  <property name="SupportedUriSchemes" type="as" access="read"/><property name="SupportedMimeTypes" type="as" access="read"/>
</interface>
<interface name="org.mpris.MediaPlayer2.Player">
  <method name="Next"/><method name="Previous"/><method name="Pause"/><method name="PlayPause"/><method name="Stop"/><method name="Play"/>
  <method name="Seek"><arg direction="in" name="Offset" type="x"/></method>
  <method name="SetPosition"><arg direction="in" name="TrackId" type="o"/><arg direction="in" name="Position" type="x"/></method>
  <method name="OpenUri"><arg direction="in" name="Uri" type="s"/></method>
  <signal name="Seeked"><arg name="Position" type="x"/></signal>
  <property name="PlaybackStatus" type="s" access="read"/><property name="Rate" type="d" access="readwrite"/>
  <property name="Metadata" type="a{sv}" access="read"/><property name="Volume" type="d" access="readwrite"/>
  <property name="Position" type="x" access="read"/><property name="MinimumRate" type="d" access="read"/>
  <property name="MaximumRate" type="d" access="read"/><property name="CanGoNext" type="b" access="read"/>
  <property name="CanGoPrevious" type="b" access="read"/><property name="CanPlay" type="b" access="read"/>
  <property name="CanPause" type="b" access="read"/><property name="CanSeek" type="b" access="read"/>
  <property name="CanControl" type="b" access="read"/>
</interface></node>`;

class P {
    constructor() {
        this.i = 0;
        this.status = opts.status;
        this.anchorT = GLib.get_monotonic_time();
        this.anchorP = 0;
        this.rate = 1;
        this.audio = null;
        this.logAnchor();
        this.startAudio();
        this.scheduleEnd();
    }

    logAnchor() {
        printerr(`anchor ${this.anchorT} ${this.anchorP} ${this.status} ${this.rate}`);
    }

    pos() {
        return this.status === 'Playing' ? this.anchorP + (GLib.get_monotonic_time() - this.anchorT) * this.rate : this.anchorP;
    }

    meta() {
        const t = tracks[this.i], v = {
            'mpris:trackid': new GLib.Variant('o', `/fake/track/${this.i}`),
            'xesam:title': new GLib.Variant('s', t.title),
            'xesam:album': new GLib.Variant('s', t.album ?? ''),
            'mpris:length': new GLib.Variant('x', Math.round((t.length_s ?? 0) * 1e6)),
        };
        if (t.artist)
            v['xesam:artist'] = new GLib.Variant('as', [t.artist]);
        if (t.art)
            v['mpris:artUrl'] = new GLib.Variant('s', t.art);
        if (t.url)
            v['xesam:url'] = new GLib.Variant('s', t.url);
        return v;
    }

    changed(props) {
        conn?.emit_signal(null, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
            new GLib.Variant('(sa{sv}as)', ['org.mpris.MediaPlayer2.Player', props, []]));
    }

    stopAudio() {
        this.audio?.force_exit();
        this.audio = null;
    }

    startAudio() {
        this.stopAudio();
        if (!opts.audio || this.status !== 'Playing')
            return;
        const ss = (this.pos() / 1e6).toFixed(3);
        this.audio = Gio.Subprocess.new(['sh', '-c',
            `exec ffmpeg -v quiet -ss ${ss} -i "${opts.audio}" -f s16le -ac 2 -ar 48000 - | pw-cat -p -a --format s16 --rate 48000 --channels 2 --target rig-sink -`],
        Gio.SubprocessFlags.NONE);
    }

    scheduleEnd() {
        if (this.endId)
            GLib.source_remove(this.endId);
        this.endId = 0;
        const len = tracks[this.i].length_s ?? 0;
        if (this.status !== 'Playing' || !len)
            return;
        const left = Math.max(10, (len * 1e6 - this.pos()) / 1000 / this.rate);
        this.endId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, left, () => {
            this.endId = 0;
            this.go(1);
            return GLib.SOURCE_REMOVE;
        });
    }

    go(d) {
        this.i = (this.i + d + tracks.length) % tracks.length;
        this.anchorT = GLib.get_monotonic_time();
        this.anchorP = 0;
        this.logAnchor();
        this.changed({Metadata: new GLib.Variant('a{sv}', this.meta())});
        this.startAudio();
        this.scheduleEnd();
    }

    setStatus(s) {
        if (s === this.status)
            return;
        this.anchorP = this.pos();
        this.anchorT = GLib.get_monotonic_time();
        this.status = s;
        this.logAnchor();
        this.changed({PlaybackStatus: new GLib.Variant('s', s)});
        this.startAudio();
        this.scheduleEnd();
    }

    seek(us) {
        this.anchorP = Math.max(0, us);
        this.anchorT = GLib.get_monotonic_time();
        this.logAnchor();
        conn?.emit_signal(null, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player', 'Seeked', new GLib.Variant('(x)', [Math.round(this.anchorP)]));
        this.startAudio();
        this.scheduleEnd();
    }
}

let conn = null;
const p = new P();
const nodeInfo = Gio.DBusNodeInfo.new_for_xml(IFACE);
const loop = new GLib.MainLoop(null, false);

const getProp = (iface, name) => {
    switch (name) {
    case 'CanQuit': case 'CanRaise': case 'HasTrackList': return new GLib.Variant('b', false);
    case 'Identity': return new GLib.Variant('s', opts.identity);
    case 'SupportedUriSchemes': case 'SupportedMimeTypes': return new GLib.Variant('as', []);
    case 'PlaybackStatus': return new GLib.Variant('s', p.status);
    case 'Rate': return new GLib.Variant('d', p.rate);
    case 'Volume': return new GLib.Variant('d', 1);
    case 'MinimumRate': return new GLib.Variant('d', 0.25);
    case 'MaximumRate': return new GLib.Variant('d', 4);
    case 'Metadata': return new GLib.Variant('a{sv}', p.meta());
    case 'Position': {
        const pos = p.pos();
        return new GLib.Variant('x', Math.round(opts.mode === 'truncating' ? Math.floor(pos / 1e6) * 1e6 : pos));
    }
    default: return new GLib.Variant('b', true);
    }
};

Gio.bus_own_name(Gio.BusType.SESSION, `org.mpris.MediaPlayer2.${opts.name}`, Gio.BusNameOwnerFlags.NONE, c => {
    conn = c;
    for (const iface of nodeInfo.interfaces) {
        c.register_object('/org/mpris/MediaPlayer2', iface, (co, sender, path, ifaceName, method, params, inv) => {
            const a = params.deepUnpack();
            if (method === 'Next')
                p.go(1);
            else if (method === 'Previous')
                p.go(-1);
            else if (method === 'Pause')
                p.setStatus('Paused');
            else if (method === 'Play')
                p.setStatus('Playing');
            else if (method === 'PlayPause')
                p.setStatus(p.status === 'Playing' ? 'Paused' : 'Playing');
            else if (method === 'Seek')
                p.seek(p.pos() + Number(a[0]));
            else if (method === 'SetPosition')
                p.seek(Number(a[1]));
            inv.return_value(null);
        }, (co, sender, path, ifaceName, name) => getProp(ifaceName, name), () => true);
    }
}, null, null);

const stdin = new Gio.DataInputStream({base_stream: new GioUnix.InputStream({fd: 0, close_fd: false})});
const readCmd = () => stdin.read_line_async(GLib.PRIORITY_DEFAULT, null, (o, res) => {
    const [line] = o.read_line_finish_utf8(res);
    if (line === null) {
        return;   // stdin closed: keep playing until killed
    }
    const [v, a] = line.trim().split(' ');
    if (v === 'next')
        p.go(1);
    else if (v === 'prev')
        p.go(-1);
    else if (v === 'pause')
        p.setStatus('Paused');
    else if (v === 'play')
        p.setStatus('Playing');
    else if (v === 'seek')
        p.seek(parseFloat(a) * 1e6);
    else if (v === 'quit')
        loop.quit();
    else if (v === 'truth')
        printerr(`truth ${p.pos() / 1e6}`);
    readCmd();
});
readCmd();
GLibUnix.signal_add_full(GLib.PRIORITY_DEFAULT, 15, () => {
    p.stopAudio();
    loop.quit();
    return GLib.SOURCE_REMOVE;
});
loop.run();
p.stopAudio();
