#!/bin/sh
# MAVLink Hub for Linux (64-bit Intel/AMD, and ARM such as a Raspberry Pi 4 or 5). Nothing else needs installing.
#
#   sh MAVLink-Hub-Linux.run              install for your user (no administrator password) and open it
#   sh MAVLink-Hub-Linux.run --no-start   install without opening it (for a headless hub)
#   sh MAVLink-Hub-Linux.run --dir DIR    install somewhere else
#
# Saved maps, flight plans and settings live in ~/.local/share/mavlink-hub and are never touched by installing,
# updating or uninstalling. To remove the program:  mavlink-hub --uninstall
set -eu
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/mavlink-hub-app"
START=1 SHORTCUTS=1
say() { printf '%s\n' "$*"; }
die() { printf 'MAVLink Hub was not installed: %s\n' "$*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) [ $# -gt 1 ] || die '--dir needs a folder'; DEST="$2"; shift ;;
    --no-start) START=0 ;;
    --update) START=0; SHORTCUTS=0 ;;      # used by the in-app updater
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1" ;;
  esac
  shift
done
DEST="${DEST%/}"
case "$DEST" in /*) ;; *) DEST="$PWD/$DEST" ;; esac

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "this computer is $(uname -m); a 64-bit Intel, AMD or ARM system is needed" ;;
esac
# Never replace a folder that holds something else.
if [ -e "$DEST" ] && [ ! -f "$DEST/mavlink-hub" ] && [ -n "$(ls -A "$DEST" 2>/dev/null)" ]; then die "$DEST already holds other files"; fi

NEW="$DEST.new" OLD="$DEST.old"
rm -rf "$NEW"
mkdir -p "$NEW"
trap 'rm -rf "$NEW"' EXIT
say "Installing MAVLink Hub in $DEST ..."
LINE=$(awk '/^__PAYLOAD__$/ { print NR + 1; exit }' "$0")
tail -n +"$LINE" "$0" | tar -xzf - -C "$NEW" || die 'the download is damaged; download it again'
[ -f "$NEW/server.js" ] && [ -f "$NEW/mavlink-hub" ] || die 'the download is damaged; download it again'
if [ -f "$NEW/runtime/node-$ARCH" ]; then
  mv "$NEW/runtime/node-$ARCH" "$NEW/runtime/node"
  rm -f "$NEW/runtime/node-x64" "$NEW/runtime/node-arm64"
  chmod +x "$NEW/runtime/node"
  "$NEW/runtime/node" -e 0 >/dev/null 2>&1 || die 'the included Node.js does not run here (a Linux from 2019 or later is needed)'
fi
chmod +x "$NEW/mavlink-hub"
if [ -f "$DEST/hub.env" ]; then cp -p "$DEST/hub.env" "$NEW/hub.env"; fi
rm -rf "$OLD"
if [ -e "$DEST" ]; then mv "$DEST" "$OLD"; fi
mv "$NEW" "$DEST" || { [ -e "$OLD" ] && mv "$OLD" "$DEST"; die "could not write $DEST"; }
rm -rf "$OLD"

if [ "$SHORTCUTS" = 1 ]; then
  APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$APPS" "$HOME/.local/bin"
  cat > "$APPS/mavlink-hub.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=MAVLink Hub
Comment=Live telemetry dashboard for your plane
Exec="$DEST/mavlink-hub"
Icon=$DEST/assets/icon.png
Terminal=false
Categories=Utility;
DESKTOP
  ln -sfn "$DEST/mavlink-hub" "$HOME/.local/bin/mavlink-hub"
  DESK="$(command -v xdg-user-dir >/dev/null 2>&1 && xdg-user-dir DESKTOP || true)"
  if [ -n "$DESK" ] && [ "$DESK" != "$HOME" ] && [ -d "$DESK" ]; then
    cp "$APPS/mavlink-hub.desktop" "$DESK/mavlink-hub.desktop"
    chmod +x "$DESK/mavlink-hub.desktop"
    command -v gio >/dev/null 2>&1 && gio set "$DESK/mavlink-hub.desktop" metadata::trusted true 2>/dev/null || true
  fi
fi

say 'Done.'
if [ "$START" = 1 ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  say 'Opening MAVLink Hub. It is also in your applications menu.'
  nohup "$DEST/mavlink-hub" >/dev/null 2>&1 &
elif [ "$SHORTCUTS" = 1 ]; then
  say "Start it from your applications menu. On a computer with no screen run:  $DEST/mavlink-hub --server"
fi
exit 0
__PAYLOAD__
