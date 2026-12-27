#!/bin/bash
# Starts the real AppImage in a Wayland session: the window must appear, a second launch must
# hand over to the first, and it must quit cleanly.
set -u
app=$(realpath "$1")
dir=$(mktemp -d)
export XDG_RUNTIME_DIR=$dir/run HOME=$dir GIFBACKUP_DATA=$dir/data
unset XDG_CONFIG_HOME
export XDG_SESSION_TYPE=wayland # as in a real login; Electron goes native Wayland on seeing this
mkdir -m700 "$XDG_RUNTIME_DIR"
# A startup entry left behind by a copy that no longer exists.
mkdir -p "$dir/data" "$dir/.config/autostart"
echo '{"autostart": true}' > "$dir/data/settings.json"
entry=$dir/.config/autostart/gif-backup.desktop
printf '[Desktop Entry]\nType=Application\nExec="/gone/old.AppImage" --hidden\n' > "$entry"
fail() { echo "FAILED: $1"; for f in "$dir"/*.log; do echo "== $f"; tail -n 20 "$f"; done; exit 1; }
trap 'kill $weston 2>/dev/null; true' EXIT

weston --backend=headless --xwayland --socket=wayland-test --idle-time=0 > "$dir/weston.log" 2>&1 &
weston=$!
for _ in $(seq 50); do
  display=$(grep -oE 'listening on display :[0-9]+' "$dir/weston.log" | grep -oE ':[0-9]+') && break
  sleep 0.1
done
export WAYLAND_DISPLAY=wayland-test DISPLAY=${display:?XWayland did not start}
window() { timeout 5 xwininfo -name "GIF Backup" 2>/dev/null | grep -q IsViewable; }

"$app" > "$dir/app.log" 2>&1 &
pid=$!
for _ in $(seq 60); do window && break; sleep 0.25; done
window || fail "no XWayland window"
kill -0 $pid 2>/dev/null || fail "the app handed off to another process"
echo "ok  window appears"

sleep 1
# Swapping the process leaves two ended helpers listed as defunct until the app quits. Nothing from
# before the swap may still be running, which would show up as a second set of these.
zygotes=$(ps -e -o stat=,args= | grep -v '^Z' | grep -- "/gif-backup --type=zygote" | grep -c -- "--no-zygote-sandbox")
[ "$zygotes" -le 1 ] || fail "$zygotes sets of helpers running"
grep -qF "Exec=\"$app\" --hidden" "$entry" || { cat "$entry"; fail "startup entry not repaired"; }
echo "ok  startup entry points at this copy"

timeout 15 "$app" > "$dir/second.log" 2>&1 || fail "second launch exited with $?"
kill -0 $pid 2>/dev/null || fail "second launch closed the first"
echo "ok  second launch hands over"

kill -TERM $pid
wait $pid; code=$?
[ $code -eq 0 ] || fail "exit code $code"
echo "ok  quits cleanly"

# What the desktop does at login.
sh -c "$(sed -n 's/^Exec=//p' "$entry")" > "$dir/login.log" 2>&1 &
pid=$!
sleep 4
kill -0 $pid 2>/dev/null || fail "didn't start at login"
window && fail "should start hidden in the tray"
echo "ok  starts hidden at login"
pkill -TERM -P $pid || kill -TERM $pid
wait $pid
exit 0
