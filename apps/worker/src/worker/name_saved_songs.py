"""Give the songs made before part names existed their verse, chorus and solo names (one-off).

Run by hand on the worker machine, from /app; nothing calls it:

    python -m src.worker.name_saved_songs --limit 3            # shows the names, saves nothing
    python -m src.worker.name_saved_songs --limit 200 --write  # saves them

It takes the retained, finished, non-demo songs that have no part names, newest first, reads
their six stems back from R2, runs the same model as the pipeline (structure/parts.py) and adds
``song_parts`` to the ``detail`` of the song's last ``extracting`` / ``completed`` event, the one
place the web reads them from. Loops, stems and bar lines are not touched. When the saved bar
lines start on the wrong beat (structure/downbeat.py) the parts are laid on the right ones.

Songs people are waiting for come first: it pauses while any job is queued or running, before the
download and again before the model, and runs at the lowest priority. One song takes about a
minute of CPU, 0.9 GB of memory (1.6 GB for ten minutes of music) and 0.3 GB of disk. It can be
stopped and started again at any time: a song that has its names is not picked again. A song that
cannot be named is logged and picked again next time, so use --skip to get past it.

Undo for a song it named (the event id is in the saved_song_named log line):
    UPDATE job_events SET detail = detail - 'song_parts' WHERE id = <event id>;

Songs named before 2026-12-24 can have the tune of an instrumental song called a "solo"
(structure/stem_check.py, FEW_VOCALS_SHARE). To name those parts again in one account's songs:

    python -m src.worker.name_saved_songs --weak-solos --user <id> --limit 200          # shows them
    python -m src.worker.name_saved_songs --weak-solos --user <id> --limit 200 --write  # saves them

It takes the songs with a "solo" scored under SURE_SOLO, runs the model again and changes only the
name and score of those parts, and only in songs with little singing. It leaves a song alone when
its owner has named a part (the player joins neighbours with one name, so the owner's name could
lose its place) and when its parts now start or end elsewhere. Songs that need no change are read
again on the next run, so give a --limit above the number of songs; there is no --skip here.

Undo for a renamed song, with one WHEN line for each [start, old score] in the solos of its
saved_song_renaming log line. Add `2>&1 | tee -a weak-solos.log` to the command: the log is the
only copy. Not for a song whose line is followed by saved_song_not_renamed; nothing was saved.
    UPDATE job_events SET detail = jsonb_set(detail, '{song_parts}', (
      SELECT jsonb_agg(CASE (p->>'start_sec')::numeric
        WHEN <start> THEN p || '{"label": "solo", "confidence": <old score>}'
        ELSE p END ORDER BY n)
      FROM jsonb_array_elements(detail->'song_parts') WITH ORDINALITY AS t(p, n)))
    WHERE id = <event id>;
"""

from __future__ import annotations

import argparse
import contextlib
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
from .structure.stem_check import FEW_VOCALS_SHARE, SURE_SOLO, part_sound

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
    "ORDER BY jobs.created_at DESC, jobs.id LIMIT %s OFFSET %s"
)
NO_OWNER_NAMES_SQL = "AND NOT EXISTS (SELECT 1 FROM song_part_fixes f WHERE f.job_id = jobs.id) "
WEAK_SOLOS_SQL = (
    "SELECT jobs.id::text, ev.id, jobs.bpm::float8, ev.detail->'song_parts' FROM jobs "
    f"JOIN job_events ev ON ev.id = ({LAST_EVENT_SQL}) "
    "WHERE jobs.status = 'done' AND NOT jobs.is_demo AND jobs.client_ip_hash <> %s "
    f"AND {RETAINED_UNTIL_SQL} > now() "
    f"AND jobs.user_id = %s {NO_OWNER_NAMES_SQL}"
    "AND jsonb_path_exists(ev.detail, "
    f"""'$.song_parts[*] ? (@.label == "solo" && @.confidence < {SURE_SOLO})') """
    "ORDER BY jobs.created_at DESC, jobs.id LIMIT %s"
)
BUSY_SQL = "SELECT EXISTS (SELECT 1 FROM jobs WHERE status NOT IN ('done', 'failed') AND expires_at > now())"
# The conditions are asked again: the song may have been deleted or blanked while it was read.
SAVE_SQL = (
    "UPDATE job_events ev SET detail = COALESCE(ev.detail, '{}'::jsonb) "
    "|| jsonb_build_object('song_parts', %s::jsonb) "
    "FROM jobs WHERE ev.id = %s AND jobs.id = ev.job_id AND jobs.client_ip_hash <> %s "
    "AND NOT COALESCE(ev.detail, '{}'::jsonb) ? 'song_parts'"
)

# Only over the parts that were read: another run may have saved in the meantime.
RENAME_SQL = (
    "UPDATE job_events ev SET detail = jsonb_set(ev.detail, '{song_parts}', %s::jsonb) "
    "FROM jobs WHERE ev.id = %s AND jobs.id = ev.job_id AND jobs.client_ip_hash <> %s "
    f"{NO_OWNER_NAMES_SQL}AND ev.detail->'song_parts' = %s::jsonb"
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


def name_song(
    job_id: str, bpm: float | None, loops: Sequence[Mapping], unsung_only: bool = False
) -> list[dict] | None:
    """One saved song's parts, or None when they cannot be told.

    With ``unsung_only`` a song with more than a little singing gives an empty list.
    """
    folder = tmpdirs.mkdtemp(prefix="sl_names_")
    try:
        paths = {
            stem: download_object(
                stem_download_r2_key(job_id, stem), os.path.join(folder, f"{stem}.wav")
            )
            for stem in STEMS
        }
        _wait_until_idle()  # the download took a while
        heard = listen(job_id, paths)
        if heard is None:
            return None
        end_sec = heard.parts[-1].end_sec
        if unsung_only and part_sound(heard.power, 0, end_sec).song_vocals >= FEW_VOCALS_SHARE:
            return []
        bars, moved = right_bars(loops, bpm, heard.downbeats, end_sec)
        log_structured("INFO", "saved_song_bars", job_id=job_id, moved_beats=moved)
        return song_parts(job_id, heard, bars, bpm)
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def _wait_until_idle() -> None:
    while True:
        with _db() as c:
            if not c.execute(BUSY_SQL).fetchone()[0]:
                return
        log_structured("INFO", "saved_songs_waiting", seconds=IDLE_POLL_SEC)
        time.sleep(IDLE_POLL_SEC)


def _step_aside() -> None:
    """User jobs get the CPU first, and this process is the one stopped if memory runs out."""
    os.nice(19)
    with contextlib.suppress(OSError), open("/proc/self/oom_score_adj", "w") as f:
        f.write("1000")


def _loops(job_id: str) -> list[dict]:
    with _db() as c:
        rows = c.execute(
            "SELECT DISTINCT start_bar, start_sec::float8 FROM loops WHERE job_id = %s", (job_id,)
        ).fetchall()
    return [{"start_bar": bar, "start_sec": sec} for bar, sec in rows]


def without_weak_solos(saved: Sequence[Mapping], found: Sequence[Mapping]) -> list[dict] | None:
    """``saved`` with its weak solos named as in ``found``; None when the two cut the song apart."""

    def spans(parts):
        return [(p["start_sec"], p["end_sec"]) for p in parts]

    if spans(saved) != spans(found):
        return None
    out = []
    for old, new in zip(saved, found, strict=True):
        weak = old["label"] == "solo" and old["confidence"] < SURE_SOLO
        if weak and new["label"] != "solo":
            old = {**old, "label": new["label"], "confidence": new["confidence"]}
        out.append(dict(old))
    return out


def rename_weak_solos(user_id: str, limit: int, write: bool) -> dict[str, int]:
    os.environ["SONG_PARTS"] = "1"  # this process only
    with _db() as c:
        songs = c.execute(WEAK_SOLOS_SQL, (PURGED_MARKER, user_id, limit)).fetchall()
    out = {"songs": len(songs), "sung": 0, "same": 0, "renamed": 0, "saved": 0, "skipped": 0}
    for job_id, event_id, bpm, before in songs:
        try:
            _wait_until_idle()
            found = name_song(job_id, bpm, _loops(job_id), unsung_only=True)
            if found == []:
                out["sung"] += 1
                continue
            after = without_weak_solos(before, found) if found else None
            if after is None:
                out["skipped"] += 1
                log_structured("WARN", "saved_song_not_renamed", job_id=job_id, named=bool(found))
                continue
            changed = [(old, new) for old, new in zip(before, after, strict=True) if old != new]
            if not changed:
                out["same"] += 1
                continue
            out["renamed"] += 1
            shown = (
                f"{o['start_sec']:.0f}s:solo({o['confidence']})>{n['label']}" for o, n in changed
            )
            print(job_id[:8], " ".join(shown))
            if write:
                # Before the save: a run that dies in between must not lose the old scores.
                solos = [(old["start_sec"], old["confidence"]) for old, _ in changed]
                log_structured(
                    "INFO", "saved_song_renaming", job_id=job_id, event_id=event_id, solos=solos
                )
                with _db() as c:
                    saved = c.execute(
                        RENAME_SQL,
                        (json.dumps(after), event_id, PURGED_MARKER, json.dumps(before)),
                    )
                    out["saved"] += saved.rowcount
                if not saved.rowcount:
                    log_structured("WARN", "saved_song_not_renamed", job_id=job_id, changed=True)
        except Exception as exc:  # noqa: BLE001 — one song must not stop the others
            out["skipped"] += 1
            log_structured("WARN", "saved_song_not_renamed", job_id=job_id, error=str(exc)[:200])
    log_structured("INFO", "saved_songs_done", write=write, **out)
    return out


def run(limit: int, write: bool, skip: int = 0) -> dict[str, int]:
    os.environ["SONG_PARTS"] = "1"  # this process only
    with _db() as c:
        songs = c.execute(SONGS_SQL, (PURGED_MARKER, limit, skip)).fetchall()
    out = {"songs": len(songs), "named": 0, "saved": 0, "skipped": 0}
    for job_id, event_id, bpm in songs:
        try:
            _wait_until_idle()
            found = name_song(job_id, bpm, _loops(job_id))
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
                if saved.rowcount:
                    log_structured("INFO", "saved_song_named", job_id=job_id, event_id=event_id)
        except Exception as exc:  # noqa: BLE001 — one song must not stop the others
            out["skipped"] += 1
            log_structured("WARN", "saved_song_not_named", job_id=job_id, error=str(exc)[:200])
    log_structured("INFO", "saved_songs_done", write=write, **out)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--limit", type=int, default=3, help="how many songs at most")
    ap.add_argument("--write", action="store_true", help="save the names (default: only show them)")
    ap.add_argument("--skip", type=int, default=0, help="leave out this many of the newest songs")
    ap.add_argument(
        "--weak-solos", action="store_true", help="instead, name weak solos again in named songs"
    )
    ap.add_argument("--user", help="with --weak-solos: whose songs")
    args = ap.parse_args()
    if args.weak_solos and (not args.user or args.skip):
        ap.error("--weak-solos needs --user and takes no --skip")
    if args.user and not args.weak_solos:
        ap.error("--user goes with --weak-solos")
    _step_aside()
    if args.weak_solos:
        print(rename_weak_solos(args.user, args.limit, args.write))
    else:
        print(run(args.limit, args.write, args.skip))


if __name__ == "__main__":
    main()
