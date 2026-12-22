#!/bin/sh
# Cut the home switch clips from the demo's six stems (see README.md). Usage: sh make-clips.sh <stems-dir>
set -eu
D=${1:?stems dir}
S=110.635229433112   # 110.885229433112 - 0.25
L=19.3235294117647   # 8 bars at 102 bpm + 0.5
f() { ls "$D"/*"$1"* | head -n 1; }
mix() { out=$1; shift; n=$#; args=""; i=0; for s in "$@"; do args="$args -i $(f "$s")"; i=$((i+1)); done
  chain=""; j=0; while [ $j -lt $n ]; do chain="$chain[$j:a]atrim=start=$S:duration=$L,asetpts=PTS-STARTPTS,aresample=44100[a$j];"; j=$((j+1)); done
  ins=""; j=0; while [ $j -lt $n ]; do ins="$ins[a$j]"; j=$((j+1)); done
  # shellcheck disable=SC2086
  ffmpeg -y -hide_banner -loglevel error $args -filter_complex "${chain}${ins}amix=inputs=$n:normalize=0,volume=0.8,alimiter=limit=0.708:level=disabled[m]" -map "[m]" -ac 2 -c:a aac -b:a 128k -movflags +faststart "$out"; }
mix lucky-ticket-chorus-full.m4a drums bass guitar keys vocals other
mix lucky-ticket-chorus-no-guitar.m4a drums bass keys vocals other
ls -l lucky-ticket-chorus-*.m4a
