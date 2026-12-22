# Home page switch clips

Two clips for the home page's "Guitar on / Guitar off" card (`src/components/landing/HomeSwitch.tsx`, `src/lib/home-switch.ts`).

- `lucky-ticket-chorus-full.m4a`: all six stems of the demo song Lucky Ticket (The Royal Sundowners, Jon's band; already the site's public demo).
- `lucky-ticket-chorus-no-guitar.m4a`: the same, without the guitar stem.

Both are cut from the demo job's own stems at the same samples:

- Start: 110.885229 s - 0.25 s (the chorus section's first beat, minus `SWITCH_PAD_SEC`).
- Length: 8 bars at 102 bpm (18.8235 s) + 2 x 0.25 s.
- Mix: plain sum of the stems (`amix` with `normalize=0`), then 0.8 gain and a limiter at -3 dBFS (the AAC encode adds up to about 2.7 dB of overshoot) (the plain sum of the stems peaks above full scale), the same chain for both clips, so they match in level apart from the guitar.
- Encoding: AAC-LC, 44.1 kHz stereo, 128 kb/s, `+faststart`.

The player loops `[SWITCH_PAD_SEC, SWITCH_PAD_SEC + SWITCH_LOOP_SEC]`, so the pad on each side absorbs encoder priming and the loop seam is real audio. To recut, run `make-clips.sh` from this folder with the stems' folder: `sh make-clips.sh <stems-dir>`.
