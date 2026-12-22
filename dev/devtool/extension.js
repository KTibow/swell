// Test rig only. Unsafe mode lets dev/ scripts use org.gnome.Shell.Eval and the Screenshot D-Bus API, and swellDev
// gives them a virtual pointer. Never install this in a real session.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class extends Extension {
    enable() {
        global.context.unsafe_mode = true;
        const seat = Clutter.get_default_backend().get_default_seat();
        const device = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        const keys = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        const ctl = () => [...Main.extensionManager.getUuids()].filter(u => u !== this.uuid).map(u => Main.extensionManager.lookup(u)).find(e => e?.stateObj?._controller)?.stateObj?._controller;
        globalThis.swellDev = {
            // Relative motion: absolute motion on a headless GNOME 50 virtual device lands x at 0 in this rig.
            move: (x, y) => {
                const [cx, cy] = global.get_pointer();
                device.notify_relative_motion(Clutter.CURRENT_TIME, x - cx, y - cy);
                // and correct for any axis that got dropped
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
                    const [ax, ay] = global.get_pointer();
                    if (ax !== x || ay !== y)
                        device.notify_relative_motion(Clutter.CURRENT_TIME, x - ax, y - ay);
                    return GLib.SOURCE_REMOVE;
                });
            },
            click: () => {
                device.notify_button(Clutter.CURRENT_TIME, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
                device.notify_button(Clutter.CURRENT_TIME, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
            },
            scrollDown: () => {
                device.notify_discrete_scroll(Clutter.CURRENT_TIME, Clutter.ScrollDirection.DOWN, Clutter.ScrollSource.WHEEL);
            },
            key: sym => {
                keys.notify_keyval(Clutter.CURRENT_TIME, sym, Clutter.KeyState.PRESSED);
                keys.notify_keyval(Clutter.CURRENT_TIME, sym, Clutter.KeyState.RELEASED);
            },
            ctl,
            state: () => {
                const c = ctl();
                if (!c)
                    return {enabled: false};
                const r = c.ui.pillRect;
                return {
                    pill: r, card: c.ui.cardRect, p: c.ui.p, target: c.ui.morphTarget, hover: c.ui.surface.hover,
                    shown: c.ui.shown, kind: c.model?.kind, lines: c.model?.lines?.length, active: c.ui.activeIndex,
                    pos: c.clock.position(imports.gi.GLib.get_monotonic_time()) / 1e6, clockMode: c.clock.mode,
                    uncertaintyMs: c.clock.uncertainty() / 1000, player: c.player?.name, track: c.track?.title, status: c.player?.status,
                    field: c.field, from: c.source.live ? 'heard' : c.source.moves ? 'tracks' : 'still', capture: c.audioDiag,
                };
            },
        };
    }

    disable() {
        global.context.unsafe_mode = false;
        delete globalThis.swellDev;
    }
}
