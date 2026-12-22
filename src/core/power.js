// Watches the battery and the power profile over D-Bus. No polling: only property changes. With neither service there,
// nothing here ever changes and the state stays "on mains".
import Gio from 'gi://Gio';

const WATCHES = [
    {name: 'org.freedesktop.UPower', path: '/org/freedesktop/UPower', iface: 'org.freedesktop.UPower', prop: 'OnBattery', key: 'onBattery', none: false},
    {name: 'org.freedesktop.UPower', path: '/org/freedesktop/UPower/devices/DisplayDevice', iface: 'org.freedesktop.UPower.Device', prop: 'Percentage', key: 'percentage', none: null},
    {name: 'org.freedesktop.UPower.PowerProfiles', path: '/org/freedesktop/UPower/PowerProfiles', iface: 'org.freedesktop.UPower.PowerProfiles', prop: 'ActiveProfile', key: 'profile', none: null},
    {name: 'net.hadess.PowerProfiles', path: '/net/hadess/PowerProfiles', iface: 'net.hadess.PowerProfiles', prop: 'ActiveProfile', key: 'legacyProfile', none: null},
    // 0 is on. This one's on the session bus.
    {session: true, name: 'org.gnome.Mutter.DisplayConfig', path: '/org/gnome/Mutter/DisplayConfig', iface: 'org.gnome.Mutter.DisplayConfig', prop: 'PowerSaveMode', key: 'screenPower', none: 0},
];

export class PowerSource {
    constructor(onChange, {busType = Gio.BusType.SYSTEM} = {}) {
        this.onChange = onChange;
        this.values = {};
        this.proxies = [];
        this.cancellable = new Gio.Cancellable();
        for (const w of WATCHES) {
            this.values[w.key] = w.none;
            Gio.DBusProxy.new_for_bus(w.session ? Gio.BusType.SESSION : busType, Gio.DBusProxyFlags.DO_NOT_AUTO_START, null, w.name, w.path, w.iface, this.cancellable, (o, res) => {
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    const read = () => this._read(w, proxy);
                    this.proxies.push([proxy, proxy.connect('g-properties-changed', read), proxy.connect('notify::g-name-owner', read)]);
                    read();
                } catch (e) {
                    // not there, or we're shutting down: the default stands
                }
            });
        }
    }

    get state() {
        const {onBattery, percentage, profile, legacyProfile, screenPower} = this.values;
        return {onBattery, percentage, profile: profile ?? legacyProfile, screenOff: screenPower !== 0};
    }

    _read(w, proxy) {
        const v = proxy.get_name_owner() ? proxy.get_cached_property(w.prop)?.unpack() ?? w.none : w.none;
        if (v !== this.values[w.key]) {
            this.values[w.key] = v;
            this.onChange();
        }
    }

    destroy() {
        this.cancellable.cancel();
        for (const [proxy, ...ids] of this.proxies)
            ids.forEach(id => proxy.disconnect(id));
        this.proxies = [];
        this.onChange = () => {};
    }
}
