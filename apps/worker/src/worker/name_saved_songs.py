"""Give the songs made before part names existed their verse, chorus and solo names (one-off).

Run by hand on the worker machine; nothing calls it:

    python -m src.worker.name_saved_songs --limit 3            # shows the names, saves nothing
    python -m src.worker.name_saved_songs --limit 200 --write  # saves them

It takes the retained, finished, non-demo songs that have no part names, newest first, reads
their six stems back from R2, runs the same model as the pipeline (structure/parts.py) and adds
``song_parts`` to the ``detail`` of the song's last ``extracting`` / ``completed`` event, the one
place the web reads them from. Loops, stems and bar lines are not touched. When the saved bar
lines start on the wrong beat (structure/downbeat.py) the parts are laid on the right ones.

Songs people are waiting for come first: it pauses while any job is queued or running. It can be
stopped and started again at any time, because a song that has its names is not picked again.
One song that fails is logged and skipped.

Undo for one song:  UPDATE job_events SET detail = detail - 'song_parts' WHERE id = <event id>;
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import time
from collections.abc import Mapping, Sequence

import numpy as np
import psycopg

from . import tmpdirs
from .cleanup import PURGED_MARKER, RETAINED_UNTIL_SQL
from .extractor.beat_grid import BeatGrid
from .logger import log_structured
from .storage.r2_uploader import download_object, stem_download_r2_key
from .structure import allin1_model as model
from .structure.downbeat import start_on_beat_one
from .structure.parts import bar_lines, listen, song_parts

STEMS = tuple(name for group in model.STEM_GROUPS.values() for name in group)
IDLE_POLL_SEC = 20

LAST_EVENT_SQL = (
    "SELECT e.id FROM job_events e WHERE e.job_id = jobs.id "
    "AND e.stage = 'extracting' AND e.phase = 'completed' "
    "ORDER BY e.created_at DESC, e.id DESC LIMIT 1"
)
SONGS_SQL = (
    "SELECT jobs.id::text, ev.id, jobs.bpm::float8 FROM jobs "
    f"JOIN job_events ev ON ev.id = ({LAST_EVENT_SQL}) "
    "WHERE jobs.status = 'done' AND NOT jobs.is_demo AND jobs.client_ip_hash <> %s "
    f"AND {RETAINED_UNTIL_SQL} > now() "
    "AND NOT COALESCE(ev.detail, '{}'::jsonb) ? 'song_parts' "
    "ORDER BY jobs.created_at DESC LIMIT %s"
)
BUSY_SQL = "SELECT EXISTS (SELECT 1 FROM jobs WHERE status NOT IN ('done', 'failed') AND expires_at > now())"
# The conditions are asked again: the song may have been deleted or blanked while it was read.
SAVE_SQL = (
    "UPDATE job_events ev SET detail = COALESCE(ev.detail, '{}'::jsonb) "
    "|| jsonb_build_object('song_parts', %s::jsonb) "
    "FROM jobs WHERE ev.id = %s AND jobs.id = ev.job_id AND jobs.client_ip_hash <> %s "
    "AND NOT COALESCE(ev.detail, '{}'::jsonb) ? 'song_parts'"
)


def _db() -> psycopg.Connection:
    return psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=10, autocommit=True)


def right_bars(
    loops: Sequence[Mapping], bpm: float | None, downbeats: np.ndarray, end_sec: float
) -> tuple[list[dict], int]:
    """The song's bars as loop rows, on the beat the model hears as beat 1, and the beats moved."""
    bars = bar_lines(loops, bpm, end_sec)
    if len(bars) < 2:
        return list(loops), 0
    beats = np.interp(np.arange(4 * (len(bars) - 1) + 1) / 4, np.arange(len(bars)), bars)
    grid = BeatGrid(float(bpm), float(beats[0]), len(beats), float(bpm), beats=tuple(beats))
    grid, found = start_on_beat_one(grid, downbeats, model.FPS)
    rows = []
    while grid.bar_start(len(rows)) < end_sec:
        rows.append({"start_bar": len(rows), "start_sec": grid.bar_start(len(rows))})
    return rows, found["moved_beats"]


def name_song(job_id: str, bpm: float | None, loops: Sequence[Mapping]) -> list[dict] | None:
    """One saved song's parts, or None when they cannot be told."""
    folder = tmpdirs.mkdtemp(prefix="sl_names_")
    try:
        paths = {
            stem: download_object(
                stem_download_r2_key(job_id, stem), os.path.join(folder, f"{stem}.wav")
            )
            for stem in STEMS
        }
        heard = listen(job_id, paths)
        if heard is None:
            return None
        bars, moved = right_bars(loops, bpm, heard.downbeats, heard.parts[-1].end_sec)
        log_structured("INFO", "saved_song_bars", job_id=job_id, moved_beats=moved)
        return song_parts(job_id, heard, bars, bpm)
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def _wait_until_idle() -> None:
    while True:
        with _db() as c:
            if not c.execute(BUSY_SQL).fetchone()[0]:
                return
        time.sleep(IDLE_POLL_SEC)


def run(limit: int, write: bool) -> dict[str, int]:
    os.environ["SONG_PARTS"] = "1"  # this process only
    with _db() as c:
        songs = c.execute(SONGS_SQL, (PURGED_MARKER, limit)).fetchall()
    out = {"songs": len(songs), "named": 0, "saved": 0, "skipped": 0}
    for job_id, event_id, bpm in songs:
        try:
            _wait_until_idle()
            with _db() as c:
                rows = c.execute(
                    "SELECT DISTINCT start_bar, start_sec::float8 FROM loops WHERE job_id = %s",
                    (job_id,),
                ).fetchall()
            loops = [{"start_bar": bar, "start_sec": sec} for bar, sec in rows]
            found = name_song(job_id, bpm, loops)
            if not found:
                out["skipped"] += 1
                log_structured("WARN", "saved_song_not_named", job_id=job_id)
                continue
            out["named"] += 1
            print(job_id[:8], " ".join(f"{p['start_sec']:.0f}s:{p['label']}" for p in found))
            if write:
                with _db() as c:
                    saved = c.execute(SAVE_SQL, (json.dumps(found), event_id, PURGED_MARKER))
                    out["saved"] += saved.rowcount
        except Exception as exc:  # noqa: BLE001 — one song must not stop the others
            out["skipped"] += 1
            log_structured("WARN", "saved_song_not_named", job_id=job_id, error=str(exc)[:200])
    log_structured("INFO", "saved_songs_done", write=write, **out)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--limit", type=int, default=3, help="how many songs at most")
    ap.add_argument("--write", action="store_true", help="save the names (default: only show them)")
    args = ap.parse_args()
    print(run(args.limit, args.write))


if __name__ == "__main__":
    main()
