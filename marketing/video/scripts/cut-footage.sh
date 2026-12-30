#!/usr/bin/env bash
# Cuts the launch ad's real footage from the DAEX Cloud Mac recording.
#   scripts/cut-footage.sh <cloud-mac-recording.mp4> [cloud-linux-recording.mp4]
# The recording is a 1440x900 `daex screen record` of a DAEX Cloud Mac: Terminal
# runs xcodebuild, then `simctl launch ... -adePreviewScreen duo-shell`, then an
# agent clicks Lanes, PRs, Scouts and Release Scout in the Simulator.
# Writes public/footage/mac-beat.mp4, phone-beat.mp4 and phone-first.png.
set -euo pipefail
src="${1:?usage: scripts/cut-footage.sh <cloud-mac-recording.mp4>}"
out="$(cd "$(dirname "$0")/.." && pwd)/public/footage"
mkdir -p "$out"
enc=(-c:v libx264 -crf 15 -preset slow -g 30 -pix_fmt yuv420p)

# The Mac: typing (2.5x), the build wait (16x), BUILD SUCCEEDED (1x), launching the app (2.5x).
ffmpeg -v error -y -i "$src" -filter_complex "\
[0:v]trim=0:4.6,setpts=(PTS-STARTPTS)/2.5[a];\
[0:v]trim=4.6:14.2,setpts=(PTS-STARTPTS)/16[b];\
[0:v]trim=14.2:15.0,setpts=PTS-STARTPTS[c];\
[0:v]trim=19.8:26.2,setpts=(PTS-STARTPTS)/2.5[d];\
[a][b][c][d]concat=n=4:v=1,fps=30[v]" -map "[v]" "${enc[@]}" "$out/mac-beat.mp4"

# The Simulator, cropped to the phone: Lanes and PRs taps (2.5x), Scouts and Release Scout (2x).
ffmpeg -v error -y -i "$src" -filter_complex "\
[0:v]crop=368:728:1005:89,split[p1][p2];\
[p1]trim=26.8:31.0,setpts=(PTS-STARTPTS)/2.5[a];\
[p2]trim=35.2:39.5,setpts=(PTS-STARTPTS)/2[b];\
[a][b]concat=n=2:v=1,fps=30,scale=736:1456:flags=lanczos[v]" -map "[v]" "${enc[@]}" "$out/phone-beat.mp4"

ffmpeg -v error -y -i "$out/phone-beat.mp4" -frames:v 1 "$out/phone-first.png"

# The pictures the capture feeds into DAEX's own Screen pane (capture/shots/launch.mjs `machine`):
# the Mac beat at 12 fps (shown at 15), and the Linux recording (a 1920x1080 `daex screen record` of
# Chromium paying on the demo checkout): the URL, the page and the card (2.7x), then Pay and the receipt (1.2x), cropped to the pane's 16:10.
frames="$(cd "$(dirname "$0")/.." && pwd)/.scratch/screen-frames"
rm -rf "$frames/mac" "$frames/linux"; mkdir -p "$frames/mac" "$frames/linux"
ffmpeg -v error -y -i "$out/mac-beat.mp4" -vf "fps=12" "$frames/mac/%03d.png"
if [ -n "${2:-}" ]; then
  ffmpeg -v error -y -i "$2" -filter_complex "\
[0:v]trim=1.8:7.2,setpts=(PTS-STARTPTS)/2.7[a];\
[0:v]trim=17.9:20.0,setpts=(PTS-STARTPTS)/1.2[b];\
[a][b]concat=n=2:v=1,fps=15,crop=1728:1080:96:0,scale=1440:900[v]" -map "[v]" "$frames/linux/%03d.png"
fi
echo "cut: $out/mac-beat.mp4 $out/phone-beat.mp4 $out/phone-first.png, frames in $frames"
