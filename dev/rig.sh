#!/bin/bash
# Throwaway headless GNOME Shell + private PipeWire + private D-Bus. Touches nothing in the real session:
# HOME, XDG_* and the bus all live under $SWELL_RIG (default ~/.cache/swell-dev/rig).
#
#   dev/rig.sh [--u2604] [--size WxH] -- CMD...    runs CMD with the session environment once the shell is up,
#                                                  then tears everything down.
#
# --u2604 runs inside the extracted Ubuntu 26.04 rootfs (real GNOME 50) under bwrap.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(dirname "$HERE")
RIG=${SWELL_RIG:-$HOME/.cache/swell-dev/rig}; SIZE=1600x900; ROOTFS=""
while [ $# -gt 0 ]; do case "$1" in
  --u2604) ROOTFS=$HOME/.cache/swell-dev/u2604/root; shift;;
  --size) SIZE=$2; shift 2;;
  --) shift; break;;
  *) echo "bad arg $1"; exit 2;;
esac; done
rm -rf "$RIG/run" "$RIG/home/.local/state" "$RIG/cache" "$RIG/config/glib-2.0"; mkdir -p "$RIG"/{run,home,data,cache,logs,config/wireplumber/wireplumber.conf.d}
chmod 700 "$RIG/run"
cat > "$RIG/config/wireplumber/wireplumber.conf.d/90-rig.conf" <<C
wireplumber.profiles = { main = { monitor.alsa = disabled, monitor.alsa-midi = disabled, monitor.bluez = disabled, monitor.bluez-midi = disabled, monitor.v4l2 = disabled, monitor.libcamera = disabled } }
C
mkdir -p "$RIG/data/gnome-shell/extensions"
rm -rf "$RIG/data/gnome-shell/extensions/"*
cp -r "$HERE/devtool" "$RIG/data/gnome-shell/extensions/swell-devtool@kendell.dev"
UUID=$(python3 -c "import json; print(json.load(open('$REPO/src/metadata.json'))['uuid'])")
if [ -d "$REPO/build/stage" ]; then cp -r "$REPO/build/stage" "$RIG/data/gnome-shell/extensions/$UUID"; fi
export UUID
export REPO
cat > "$RIG/inner.sh" <<'I'
#!/bin/bash
set -u
RIG=$1; SIZE=$2; shift 2
export HOME=$RIG/home XDG_RUNTIME_DIR=$RIG/run XDG_CONFIG_HOME=$RIG/config XDG_DATA_HOME=$RIG/data XDG_CACHE_HOME=$RIG/cache
export GSETTINGS_BACKEND=keyfile
if [ -z "${RIG_GPU:-}" ]; then export LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe MESA_LOADER_DRIVER_OVERRIDE=llvmpipe LP_NUM_THREADS=${LP_NUM_THREADS:-2}; fi
export DBUS_SYSTEM_BUS_ADDRESS=unix:path=$RIG/run/fake-system-bus NO_AT_BRIDGE=1 GTK_A11Y=none XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME
unset DISPLAY WAYLAND_DISPLAY
L=$RIG/logs
# A private empty "system bus", so the shell can't reach the real logind or GDM.
dbus-daemon --session --nofork --nopidfile --address="$DBUS_SYSTEM_BUS_ADDRESS" > $L/sysbus.log 2>&1 &
SB=$!
sleep 0.2
pipewire > $L/pipewire.log 2>&1 &
PW=$!
sleep 0.4
wireplumber > $L/wireplumber.log 2>&1 &
WP=$!
pipewire-pulse > $L/pw-pulse.log 2>&1 &
PP=$!
sleep 0.6
pw-cli create-node adapter '{ factory.name=support.null-audio-sink node.name=rig-sink media.class=Audio/Sink object.linger=true audio.position=[FL FR] priority.session=2000 }' >/dev/null
pw-cli create-node adapter '{ factory.name=support.null-audio-sink node.name=rig-mic media.class=Audio/Source/Virtual object.linger=true audio.position=[FL FR] priority.session=2000 }' >/dev/null
gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.shell welcome-dialog-last-shown-version '999' 2>/dev/null
gsettings set org.gnome.desktop.interface toolkit-accessibility false
gsettings set org.gnome.shell enabled-extensions "['swell-devtool@kendell.dev','$UUID']"
gnome-shell --headless --wayland --no-x11 --virtual-monitor "$SIZE" ${RIG_SHELL_ARGS---force-animations} > $L/shell.log 2>&1 &
SH=$!
for i in $(seq 1 120); do
  if gdbus call --session -d org.gnome.Shell -o /org/gnome/Shell -m org.freedesktop.DBus.Properties.Get org.gnome.Shell ShellVersion >/dev/null 2>&1; then break; fi
  kill -0 $SH 2>/dev/null || { echo "shell died"; tail -20 $L/shell.log; break; }
  sleep 0.5
done
export WAYLAND_DISPLAY=wayland-0
"$@"
RC=$?
kill $SH 2>/dev/null; sleep 0.5; kill -9 $SH 2>/dev/null
kill $PP $WP $PW $SB 2>/dev/null
wait 2>/dev/null
exit $RC
I
chmod +x "$RIG/inner.sh"
# The whole session gets its own process group, so it dies as one whatever happens to this script.
PGID=
cleanup() {
  trap - EXIT INT TERM HUP
  if [ -n "$PGID" ]; then
    kill -TERM -- "-$PGID" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$PGID" 2>/dev/null || break; sleep 0.2; done
    kill -KILL -- "-$PGID" 2>/dev/null
  fi
  # D-Bus-activated services can start their own sessions and escape the group. They all carry the rig's path.
  for sig in TERM KILL; do
    pgrep -f "$RIG/" | grep -vx "$$" | xargs -r kill -$sig 2>/dev/null
    sleep 0.3
  done
  for m in "$RIG/run/gvfs" "$RIG/run/doc"; do
    mountpoint -q "$m" 2>/dev/null && { fusermount3 -uz "$m" 2>/dev/null || fusermount -uz "$m" 2>/dev/null; }
  done
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM HUP
PIN=()
[ -n "${RIG_CPUS:-}" ] && PIN=(taskset -c "$RIG_CPUS")
if [ -n "$ROOTFS" ]; then
  grep -q "^$(id -un):" "$ROOTFS/etc/passwd" 2>/dev/null || echo "$(id -un):x:$(id -u):$(id -g)::$RIG/home:/bin/bash" >> "$ROOTFS/etc/passwd"
  grep -q "^$(id -gn):" "$ROOTFS/etc/group" 2>/dev/null || echo "$(id -gn):x:$(id -g):" >> "$ROOTFS/etc/group"
  setsid --wait "${PIN[@]}" bwrap --unshare-user --uid "$(id -u)" --gid "$(id -g)" --unshare-pid --die-with-parent \
    --bind "$ROOTFS" / --dev /dev --proc /proc --tmpfs /tmp --dir /run --dir /run/lock \
    --dev-bind /dev/dri /dev/dri --ro-bind /sys /sys --ro-bind-try /run/udev /run/udev \
    --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind /etc/hosts /etc/hosts --ro-bind /etc/ssl/certs /etc/ssl/certs \
    --bind "$HOME/.cache/swell-dev" "$HOME/.cache/swell-dev" --ro-bind "$REPO" "$REPO" \
    --setenv PATH /usr/bin:/bin:/usr/sbin:/sbin --setenv LANG C.UTF-8 --setenv REPO "$REPO" --setenv RIG_SHELL_ARGS "${RIG_SHELL_ARGS---force-animations}" --setenv UUID "$UUID" --setenv SWELL_ASSETS "${SWELL_ASSETS:-}" --setenv XDG_RUNTIME_DIR "$RIG/run" --setenv HOME "$RIG/home" \
    dbus-run-session -- "$RIG/inner.sh" "$RIG" "$SIZE" "$@" &
else
  setsid --wait "${PIN[@]}" dbus-run-session -- "$RIG/inner.sh" "$RIG" "$SIZE" "$@" &
fi
PGID=$!
wait "$PGID"
RC=$?
cleanup
exit $RC
