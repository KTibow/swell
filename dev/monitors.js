// Sets the rig's monitors: gjs -m dev/monitors.js INDEX:SCALE:PRIMARY ..., left to right, and the rest off.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const NAME = 'org.gnome.Mutter.DisplayConfig';
const proxy = Gio.DBusProxy.new_for_bus_sync(Gio.BusType.SESSION, 0, null, NAME, `/${NAME.replaceAll('.', '/')}`, NAME, null);
const [serial, monitors, , props] = proxy.call_sync('GetCurrentState', null, 0, -1, null).recursiveUnpack();
const logical = (props['layout-mode'] ?? 1) === 1;
let x = 0;
const layout = ARGV.map(arg => {
    const [i, scale, primary] = arg.split(':').map(Number);
    const [[connector], modes] = monitors[i];
    const mode = modes.find(m => m[6]['is-current']) ?? modes[0];
    const at = x;
    x += Math.round(mode[1] / (logical ? scale : 1));
    return [at, 0, scale, 0, !!primary, [[connector, mode[0], {}]]];
});
proxy.call_sync('ApplyMonitorsConfig', new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 1, layout, {}]), 0, -1, null);
