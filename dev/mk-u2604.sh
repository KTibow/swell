#!/bin/bash
# Download Ubuntu 26.04 gnome-shell closure into a private root (no root privileges). Test rig only.
set -u
B=$HOME/.cache/swell-dev/u2604; A=$B/apt; R=$B/root
mkdir -p $A/state/lists/partial $A/cache/archives/partial $A/etc/apt.conf.d $A/etc/preferences.d $A/etc/trusted.gpg.d $R
touch $A/state/status
cat > $A/etc/sources.list <<S
deb [trusted=yes arch=amd64] https://archive.ubuntu.com/ubuntu resolute main universe
deb [trusted=yes arch=amd64] https://archive.ubuntu.com/ubuntu resolute-updates main universe
S
O="-o Dir::State=$A/state -o Dir::State::status=$A/state/status -o Dir::Cache=$A/cache -o Dir::Etc=$A/etc -o Dir::Etc::sourcelist=$A/etc/sources.list -o Dir::Etc::sourceparts=- -o Debug::NoLocking=1 -o APT::Architecture=amd64 -o APT::Install-Recommends=false -o Acquire::Languages=none -o APT::Get::AllowUnauthenticated=true -o Dpkg::Use-Pty=0"
apt-get $O update || exit 1
apt-get $O -y --download-only install gnome-shell gjs mutter-dev-bin dbus dbus-user-session dconf-service dconf-cli libgl1-mesa-dri mesa-libgallium pipewire wireplumber pipewire-pulse pipewire-bin adwaita-icon-theme fonts-cantarell fonts-noto-core libglib2.0-bin ca-certificates xdg-desktop-portal bash dash coreutils grep sed findutils util-linux procps gawk libc-bin libglx-mesa0 libegl-mesa0 libgbm1 fontconfig ffmpeg fonts-noto-cjk 2>&1 | tail -15
du -sh $A/cache/archives; ls $A/cache/archives/*.deb | wc -l
for d in $A/cache/archives/*.deb; do dpkg-deb -x "$d" "$R" || echo FAIL $d; done
rm -f $A/cache/archives/*.deb
cat > $B/post.sh <<'P'
ldconfig; glib-compile-schemas /usr/share/glib-2.0/schemas
/usr/lib/x86_64-linux-gnu/gdk-pixbuf-2.0/gdk-pixbuf-query-loaders --update-cache
fc-cache -f; gio-querymodules /usr/lib/x86_64-linux-gnu/gio/modules; update-mime-database /usr/share/mime
gnome-shell --version
P
bwrap --unshare-user --uid 0 --gid 0 --bind $R / --dev /dev --proc /proc --tmpfs /tmp --ro-bind $B/post.sh /post.sh --setenv PATH /usr/bin:/bin:/usr/sbin:/sbin bash /post.sh 2>&1 | tail -3
du -sh $R
echo DONE
