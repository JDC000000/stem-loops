"""Put right a key that the song's own chords contradict.

``bpm_key.detect_bpm_and_key`` guesses the key from the sum of all the notes. On loud guitar
songs that guess can land nowhere near the chords: a song built on A, D and E came out as Db
major. The chords are recognised separately and shown right beside the key, so when the two
cannot both be true, the chords win. This only steps in when the key explains almost none of the
chord time and another key explains nearly all of it; every other song keeps the key it had.
"""

from __future__ import annotations

_PITCH = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
_NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]  # as bpm_key writes them

# Steps above the key note -> is the chord there minor. The seventh step's own chord is
# diminished and rare; minor keys use both a minor and a major chord on the fourth and on the fifth.
_MAJOR_KEY = {(0, False), (2, True), (4, True), (5, False), (7, False), (9, True)}
# The major chord one whole step below the key note is common in rock, so it may be there. It never
# speaks FOR a major key: C, F and G would then fit G major as well as C major.
_BORROWED = {(10, False)}
_MINOR_KEY = {
    (0, True),
    (3, False),
    (5, True),
    (5, False),
    (7, True),
    (7, False),
    (8, False),
    (10, False),
}

MIN_CHORD_SEC = 30.0  # less than this is too little to overrule anything
MIN_READABLE = 0.5  # nor is a song whose chords were mostly not made out
WRONG_BELOW = 0.25
RIGHT_ABOVE = 0.80


def _chord(label: object) -> tuple[int, bool | None] | None:
    """(root 0-11, minor?) of a label such as "C#:min7" or "Bb". minor is None for a chord with
    no third ("E:5", "D:sus4"): it says nothing about major or minor. The whole answer is None for
    no chord, an unreadable one, or a diminished or augmented one."""
    if not isinstance(label, str) or not label or label[0] not in _PITCH:
        return None
    root, _, kind = label.partition("/")[0].partition(":")
    pitch = (_PITCH[root[0]] + root.count("#") - root[1:].count("b")) % 12
    if kind.startswith(("dim", "hdim", "aug")):
        return None
    if kind.startswith("sus") or kind == "5":
        return pitch, None
    return pitch, kind.startswith("min")


def _parse_key(key: object) -> tuple[int, str] | None:
    root, _, mode = key.partition(" ") if isinstance(key, str) else ("", "", "")
    return (_NOTES.index(root), mode) if root in _NOTES and mode in ("major", "minor") else None


def key_that_fits(detected: object, segments: object) -> str | None:
    """The key to show instead of ``detected``, or None to keep it. ``segments`` is the
    ``segments`` list of play.chords.json."""
    parsed = _parse_key(detected)
    if parsed is None or not isinstance(segments, list):
        return None
    seconds: dict[tuple[int, bool | None], float] = {}
    unread = 0.0
    for seg in segments:
        length = float(seg.get("end_sec") or 0) - float(seg.get("start_sec") or 0)
        if not length > 0 or seg.get("label") == "N":  # N: nothing is played
            continue
        chord = _chord(seg.get("label"))
        if chord is None:
            unread += length
        else:
            seconds[chord] = seconds.get(chord, 0.0) + length
    total = sum(seconds.values())
    if total < MIN_CHORD_SEC or total < MIN_READABLE * (total + unread):
        return None

    def explained(tonic: int, mode: str, borrowed: bool = True) -> float:
        fits = _MINOR_KEY
        if mode == "major":
            fits = _MAJOR_KEY | _BORROWED if borrowed else _MAJOR_KEY
        either = {(step, None) for step, _ in fits}
        return (
            sum(s for (r, m), s in seconds.items() if ((r - tonic) % 12, m) in fits | either)
            / total
        )

    def at_home(tonic: int, mode: str) -> float:
        return (
            seconds.get((tonic, mode == "minor"), 0.0) + seconds.get((tonic, None), 0.0)
        ) / total

    if explained(*parsed) >= WRONG_BELOW:
        return None
    if sum(s for (root, _), s in seconds.items() if root == parsed[0]) > total / 2:
        return None  # the song sits on the key's own note
    # Keys that share their chords (C major, A minor) are told apart by which home chord is
    # played longest; if neither is, the major one. The same note as before is not a new key:
    # major or minor on one note is a finer question than this can settle.
    best = max(
        (
            (explained(tonic, mode, borrowed=False) + at_home(tonic, mode), mode == "major", tonic)
            for tonic in range(12)
            for mode in ("major", "minor")
            if explained(tonic, mode) >= RIGHT_ABOVE and at_home(tonic, mode) > 0
        ),
        default=None,
    )
    if best is None or best[2] == parsed[0]:
        return None
    return f"{_NOTES[best[2]]} {'major' if best[1] else 'minor'}"
