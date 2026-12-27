#!/bin/bash
# Starts the real AppImage in a Wayland session: the window must appear, a second launch must
# hand over to the first, and it must quit cleanly.
set -u
app=$(realpath "$1")
dir=$(mktemp -d)
export XDG_RUNTIME_DIR=$dir/run HOME=$dir GIFBACKUP_DATA=$dir/data
mkdir -m700 "$XDG_RUNTIME_DIR"
fail() { echo "FAILED: $1"; tail -20 "$dir"/*.log; exit 1; }
trap 'kill $weston 2>/dev/null; true' EXIT

weston --backend=headless --xwayland --socket=wayland-test --idle-time=0 > "$dir/weston.log" 2>&1 &
weston=$!
for _ in $(seq 50); do
  display=$(grep -oE 'listening on display :[0-9]+' "$dir/weston.log" | grep -oE ':[0-9]+') && break
  sleep 0.1
done
export WAYLAND_DISPLAY=wayland-test DISPLAY=${display:?XWayland did not start}
window() { timeout 5 xwininfo -root -tree 2>/dev/null | grep '"GIF Backup"' >/dev/null; }

"$app" > "$dir/app.log" 2>&1 &
pid=$!
for _ in $(seq 60); do window && break; sleep 0.25; done
window || fail "no window"
kill -0 $pid 2>/dev/null || fail "the app handed off to another process"
echo "ok  window appears"

timeout 15 "$app" > "$dir/second.log" 2>&1 || fail "second launch exited with $?"
kill -0 $pid 2>/dev/null || fail "second launch closed the first"
echo "ok  second launch hands over"

main=$(pgrep -f "/gif-backup" | while read -r p; do
  tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q -- --type= || { grep -zq "GIFBACKUP_DATA=$GIFBACKUP_DATA" "/proc/$p/environ" 2>/dev/null && echo "$p"; }
done | head -1)
kill -TERM "${main:?main process not found}"
wait $pid; code=$?
[ $code -eq 0 ] || fail "exit code $code"
echo "ok  quits cleanly"
