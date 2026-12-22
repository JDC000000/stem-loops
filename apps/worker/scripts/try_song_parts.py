#!/usr/bin/env python3
"""Detect the parts of finished songs and print them, to judge the names by ear.

    python apps/worker/scripts/try_song_parts.py WEIGHTS_DIR OUT.json SONG [...]

SONG is a public job id (its stems are fetched from stem-loops.com) or a folder holding the six
stems, named drums.*, bass.*, vocals.*, guitar.*, keys.* and other.*. Writes nothing anywhere
but OUT.json, which holds the parts found by all weight sets together and by each one alone.
"""

import json
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import librosa
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from worker.structure import allin1_model as model  # noqa: E402
from worker.structure.parts import load_folds, to_payload  # noqa: E402

SITE = "https://stem-loops.com"
STEMS = ("drums", "bass", "vocals", "guitar", "keys", "other")


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read()


def stem_files(song: str, tmp: Path) -> dict[str, Path]:
    if Path(song).is_dir():
        found = {p.stem: p for p in Path(song).iterdir() if p.stem in STEMS}
    else:
        listing = json.loads(fetch(f"{SITE}/api/jobs/{song}/stems"))
        found = {}
        for item in listing["stems"]:
            path = tmp / f"{item['stem']}.ogg"
            path.write_bytes(fetch(item["signed_url"]))
            found[item["stem"]] = path
    missing = set(STEMS) - set(found)
    if missing:
        raise SystemExit(f"{song}: no {', '.join(sorted(missing))} stem")
    return found


def main() -> None:
    weights, out, *songs = sys.argv[1:]
    folds = load_folds(Path(weights))
    if not folds or not songs:
        raise SystemExit(__doc__)
    results = {}
    for song in songs:
        with tempfile.TemporaryDirectory() as tmp:
            stems = {
                name: librosa.load(path, sr=model.SAMPLE_RATE, mono=True)[0]
                for name, path in stem_files(song, Path(tmp)).items()
            }
        began = time.monotonic()
        spec = model.stem_spectrograms(stems)
        outs = [model.activations(spec, w) for w in folds]
        seconds = time.monotonic() - began
        sections = np.mean([o[0] for o in outs], axis=0)
        labels = np.mean([o[1] for o in outs], axis=0)
        no_bars = np.array([])
        results[song] = {
            "seconds": round(seconds, 1),
            "folds": len(folds),
            "all": to_payload(model.decode_parts(sections, labels), no_bars),
            "each": [to_payload(model.decode_parts(*o), no_bars) for o in outs],
        }
        print(f"\n{song} ({len(folds)} weight sets, {seconds:.0f} s)")
        for p in results[song]["all"]:
            m, s = divmod(int(p["start_sec"]), 60)
            print(f"  {m}:{s:02d}  {p['label']:<13} {p['confidence']:.2f}")
    Path(out).write_text(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()
